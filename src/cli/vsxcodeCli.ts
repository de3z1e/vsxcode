// Standalone headless/routed VSXcode CLI: `vsxcode mcp`, `vsxcode sync`, `vsxcode check` (zero vscode imports).
import { execFile as execFileCallback, spawn } from 'child_process';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { promisify } from 'util';

import { resolveEffectiveFormatConfigPath } from '../agent/formatConfig';
import { createHeadlessBackend } from '../agent/headlessCore';
import { startMcpStdioServer } from '../agent/mcpProtocol';
import { resolveRealPath } from '../agent/projectOps';
import type { ProjectSyncResult } from '../agent/projectOps';
import {
    SocketConnectError,
    createRoutedToolBackend,
    createSocketToolClient,
    findLiveSocketForWorkspace,
    resolveHeadlessWorkspaceRoot
} from '../agent/socketBridge';
import type {
    AgentToolErrorResult,
    AgentToolName,
    AgentToolResult,
    BuildToolResult,
    DiagnosticsResult,
    StaleDependentWarning
} from '../agent/tools';
import { findSwiftFormatBinary } from '../utils/swiftFormatBinary';

const execFile = promisify(execFileCallback);

export interface SwiftFormatDiagnostic {
    file: string;
    line: number;
    column: number;
    severity: 'error' | 'warning' | 'note';
    rule?: string;
    message: string;
}

export interface FormatCheckResult {
    binaryPath: string;
    configPath: string | null;
    formattedFiles: string[];
    unchangedFiles: string[];
    errors: Array<{ file: string; line: number; column: number; message: string }>;
}

export interface LintCheckResult {
    binaryPath: string;
    configPath: string | null;
    warningCount: number;
    errorCount: number;
    diagnostics: SwiftFormatDiagnostic[];
}

export interface CheckCliResult {
    ok: boolean;
    mode: 'window' | 'headless';
    workspacePath: string;
    files: string[];
    format?: FormatCheckResult;
    diagnostics: DiagnosticsResult | null;
    lint?: LintCheckResult;
    build?: BuildToolResult;
    staleDependents: StaleDependentWarning[];
    warnings: string[];
    code?: string;
    error?: string;
}

export interface SyncCliResult {
    ok: boolean;
    mode: 'window' | 'headless';
    workspacePath?: string;
    projectFile?: string;
    format?: 'pbxproj' | 'xcproj';
    swift?: ProjectSyncResult['swift'];
    dataModels?: ProjectSyncResult['dataModels'];
    changes?: string[];
    changed?: boolean;
    warnings?: string[];
    code?: string;
    error?: string;
}

export type ParsedCliCommand =
    | { ok: true; command: 'version' }
    | { ok: true; command: 'help' }
    | { ok: true; command: 'mcp'; workspace?: string }
    | { ok: true; command: 'sync'; workspace?: string; projectFile?: string; pruneMissing: boolean; json: boolean }
    | {
        ok: true;
        command: 'check';
        workspace?: string;
        files?: string[];
        allowColdCache: boolean;
        lint: boolean;
        format: boolean;
        build: boolean;
        json: boolean;
    }
    | { ok: false; error: string; json: boolean };

export function readExtensionVersion(): string {
    try {
        const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        return pkg.version || '0.0.0';
    } catch {
        return '0.0.0';
    }
}

function usageText(): string {
    return [
        `vsxcode v${readExtensionVersion()} — VSXcode Native AI Agent CLI`,
        '',
        'Usage:',
        '  vsxcode mcp [--workspace <dir>]',
        '      Run the stdio MCP server (routes to an open VS Code window or headless core).',
        '',
        '  vsxcode sync [--workspace <dir>] [--project <path>] [--prune-missing] [--json]',
        '      Reconcile .swift and .xcdatamodeld files with the Xcode project.',
        '',
        '  vsxcode check [--workspace <dir>] [--files <path...>] [--allow-cold-cache]',
        '                [--format] [--lint] [--build] [--json]',
        '      Verify Swift files (defaults to git modified/untracked .swift files).',
        '      Exit codes: 0 pass, 1 compiler/lint/format/build errors, 2 usage/setup error.',
        '',
        '  vsxcode --version | --help',
        ''
    ].join('\n');
}

export function parseCliArgs(argv: readonly string[]): ParsedCliCommand {
    const wantsJson = argv.includes('--json');
    if (argv.length === 0) {
        return { ok: true, command: 'help' };
    }

    const first = argv[0];
    if (first === '--version' || first === '-v') {
        return { ok: true, command: 'version' };
    }
    if (first === '--help' || first === '-h') {
        return { ok: true, command: 'help' };
    }

    const rest = argv.slice(1);
    if (rest.includes('--help') || rest.includes('-h')) {
        return { ok: true, command: 'help' };
    }

    const takeValue = (args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } | { error: string } => {
        const current = args[index];
        const eqIdx = current.indexOf('=');
        if (eqIdx !== -1) {
            const val = current.slice(eqIdx + 1);
            if (!val) { return { error: `Flag "${flag}" requires a non-empty value` }; }
            return { value: val, nextIndex: index };
        }
        const next = args[index + 1];
        if (!next || next.startsWith('-')) {
            return { error: `Flag "${flag}" requires a value` };
        }
        return { value: next, nextIndex: index + 1 };
    };

    if (first === 'mcp') {
        let workspace: string | undefined;
        for (let i = 0; i < rest.length; i += 1) {
            const arg = rest[i];
            if (arg === '--workspace' || arg.startsWith('--workspace=')) {
                const taken = takeValue(rest, i, '--workspace');
                if ('error' in taken) { return { ok: false, error: taken.error, json: wantsJson }; }
                workspace = taken.value;
                i = taken.nextIndex;
            } else {
                return { ok: false, error: `Unknown argument for mcp: ${arg}`, json: wantsJson };
            }
        }
        return { ok: true, command: 'mcp', workspace };
    }

    if (first === 'sync') {
        let workspace: string | undefined;
        let projectFile: string | undefined;
        let pruneMissing = false;
        let json = false;
        for (let i = 0; i < rest.length; i += 1) {
            const arg = rest[i];
            if (arg === '--workspace' || arg.startsWith('--workspace=')) {
                const taken = takeValue(rest, i, '--workspace');
                if ('error' in taken) { return { ok: false, error: taken.error, json: wantsJson }; }
                workspace = taken.value;
                i = taken.nextIndex;
            } else if (arg === '--project' || arg.startsWith('--project=')) {
                const taken = takeValue(rest, i, '--project');
                if ('error' in taken) { return { ok: false, error: taken.error, json: wantsJson }; }
                projectFile = taken.value;
                i = taken.nextIndex;
            } else if (arg === '--prune-missing') {
                pruneMissing = true;
            } else if (arg === '--json') {
                json = true;
            } else {
                return { ok: false, error: `Unknown argument for sync: ${arg}`, json: wantsJson };
            }
        }
        return { ok: true, command: 'sync', workspace, projectFile, pruneMissing, json };
    }

    if (first === 'check') {
        let workspace: string | undefined;
        let files: string[] | undefined;
        let allowColdCache = false;
        let lint = false;
        let format = false;
        let build = false;
        let json = false;

        for (let i = 0; i < rest.length; i += 1) {
            const arg = rest[i];
            if (arg === '--workspace' || arg.startsWith('--workspace=')) {
                const taken = takeValue(rest, i, '--workspace');
                if ('error' in taken) { return { ok: false, error: taken.error, json: wantsJson }; }
                workspace = taken.value;
                i = taken.nextIndex;
            } else if (arg.startsWith('--files=')) {
                const val = arg.slice('--files='.length);
                if (!val) { return { ok: false, error: 'Flag "--files" requires at least one file path', json: wantsJson }; }
                files ??= [];
                files.push(val);
            } else if (arg === '--files') {
                files ??= [];
                let collected = 0;
                while (i + 1 < rest.length && !rest[i + 1].startsWith('-')) {
                    i += 1;
                    files.push(rest[i]);
                    collected += 1;
                }
                if (collected === 0) {
                    return { ok: false, error: 'Flag "--files" requires at least one file path', json: wantsJson };
                }
            } else if (arg === '--allow-cold-cache') {
                allowColdCache = true;
            } else if (arg === '--lint') {
                lint = true;
            } else if (arg === '--format') {
                format = true;
            } else if (arg === '--build') {
                build = true;
            } else if (arg === '--json') {
                json = true;
            } else {
                return { ok: false, error: `Unknown argument for check: ${arg}`, json: wantsJson };
            }
        }
        return {
            ok: true,
            command: 'check',
            workspace,
            files,
            allowColdCache,
            lint,
            format,
            build,
            json
        };
    }

    return { ok: false, error: `Unknown command: ${first}`, json: wantsJson };
}

function canonicalRealPath(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    try {
        const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
        return process.platform === 'darwin' ? real.normalize('NFC') : real;
    } catch {
        return process.platform === 'darwin' ? resolved.normalize('NFC') : resolved;
    }
}

function normalizePathForCompare(p: string): string {
    return process.platform === 'darwin' ? p.normalize('NFC') : p;
}

function isWithinRoot(realRoot: string, realTarget: string): boolean {
    const r = process.platform === 'darwin' ? realRoot.normalize('NFC').toLowerCase() : realRoot;
    const t = process.platform === 'darwin' ? realTarget.normalize('NFC').toLowerCase() : realTarget;
    return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function toPosixRel(realRoot: string, realTarget: string): string {
    return path.relative(normalizePathForCompare(realRoot), normalizePathForCompare(realTarget)).split(path.sep).join('/');
}

export function parseGitPorcelainZ(stdout: string): string[] {
    if (!stdout) { return []; }
    const entries = stdout.split('\0');
    const paths: string[] = [];
    for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        if (entry.length < 4) { continue; }
        const x = entry[0];
        const y = entry[1];
        const filePath = entry.slice(3);
        // In porcelain v1 `-z`, rename/copy entries emit `XY newpath\0oldpath\0`; skip the old path.
        if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
            i += 1;
        }
        if (x === 'D' || y === 'D') {
            continue;
        }
        if (filePath.length > 0) {
            paths.push(filePath);
        }
    }
    return paths;
}

const SWIFT_FORMAT_LINE_RE = /^(.+?):(\d+):(\d+):\s*(warning|error|note):\s*(.+)$/;
const LEADING_RULE_RE = /^\[([^\]]+)\]\s*(.*)$/;
const TRAILING_RULE_RE = /^(.*?)\s*\[([^\]]+)\]$/;

export function parseSwiftFormatStderr(
    stderr: string,
    workspaceRoot: string
): { diagnostics: SwiftFormatDiagnostic[]; unparsedError: string | null } {
    const realRoot = canonicalRealPath(workspaceRoot);
    const diagnostics: SwiftFormatDiagnostic[] = [];
    const unparsedLines: string[] = [];

    for (const rawLine of stderr.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) { continue; }
        const match = SWIFT_FORMAT_LINE_RE.exec(line);
        if (!match) {
            unparsedLines.push(line);
            continue;
        }
        const [, rawFile, lineNumStr, colNumStr, sev, rest] = match;
        let rule: string | undefined;
        let message = rest.trim();
        const leading = LEADING_RULE_RE.exec(message);
        if (leading) {
            rule = leading[1];
            message = leading[2].trim();
        } else {
            const trailing = TRAILING_RULE_RE.exec(message);
            if (trailing) {
                message = trailing[1].trim();
                rule = trailing[2];
            }
        }
        let relFile = rawFile;
        try {
            const realFile = resolveRealPath(rawFile);
            if (isWithinRoot(realRoot, realFile)) {
                relFile = toPosixRel(realRoot, realFile);
            }
        } catch { /* keep rawFile */ }

        diagnostics.push({
            file: relFile,
            line: Number.parseInt(lineNumStr, 10),
            column: Number.parseInt(colNumStr, 10),
            severity: sev as 'error' | 'warning' | 'note',
            ...(rule ? { rule } : {}),
            message
        });
    }

    return {
        diagnostics,
        unparsedError: unparsedLines.length > 0 ? unparsedLines.join('\n') : null
    };
}

function runCancellableProcess(
    binary: string,
    args: readonly string[],
    cwd: string,
    signal?: AbortSignal
): Promise<{ stdout: string; stderr: string; exitCode: number; cancelled: boolean }> {
    if (signal?.aborted) {
        return Promise.resolve({ stdout: '', stderr: '', exitCode: 0, cancelled: true });
    }
    return new Promise((resolve) => {
        const proc = spawn(binary, [...args], {
            cwd,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: true
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let settled = false;
        let killTimer: NodeJS.Timeout | undefined;

        const killGroup = (sig: NodeJS.Signals): void => {
            if (proc.pid !== undefined) {
                try { process.kill(-proc.pid, sig); return; } catch { /* fallback */ }
            }
            try { proc.kill(sig); } catch { /* already gone */ }
        };

        const onAbort = (): void => {
            killGroup('SIGTERM');
            killTimer = setTimeout(() => {
                if (!settled) { killGroup('SIGKILL'); }
            }, 500);
            killTimer.unref();
        };

        signal?.addEventListener('abort', onAbort, { once: true });
        proc.stdout?.on('data', (chunk: Buffer) => { stdoutChunks.push(chunk); });
        proc.stderr?.on('data', (chunk: Buffer) => { stderrChunks.push(chunk); });

        const finish = (exitCode: number): void => {
            if (settled) { return; }
            settled = true;
            if (killTimer) { clearTimeout(killTimer); }
            signal?.removeEventListener('abort', onAbort);
            resolve({
                stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                stderr: Buffer.concat(stderrChunks).toString('utf8'),
                exitCode,
                cancelled: Boolean(signal?.aborted)
            });
        };

        proc.on('close', (code) => finish(code ?? 1));
        proc.on('error', (err) => {
            stderrChunks.push(Buffer.from(err.message, 'utf8'));
            finish(1);
        });
    });
}

async function routeToolCall(
    startDir: string,
    name: AgentToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal
): Promise<{ mode: 'window' | 'headless'; workspaceRoot: string; result: AgentToolResult }> {
    const live = findLiveSocketForWorkspace(startDir);
    if (live) {
        try {
            const client = createSocketToolClient(live.socketPath);
            const result = await client.callTool(name, args, signal);
            return { mode: 'window', workspaceRoot: canonicalRealPath(live.workspacePath), result };
        } catch (error) {
            if (!(error instanceof SocketConnectError)) {
                throw error;
            }
            // Pre-request connection failure (stale/closing window): fall through to headless.
        }
    }
    const workspaceRoot = canonicalRealPath(resolveHeadlessWorkspaceRoot(startDir));
    const result = await createHeadlessBackend(workspaceRoot).callTool(name, args, signal);
    return { mode: 'headless', workspaceRoot, result };
}

async function routeSyncCall(
    startDir: string,
    params: { projectFile?: string; pruneMissing?: boolean },
    signal?: AbortSignal
): Promise<{ mode: 'window' | 'headless'; workspaceRoot: string; result: ProjectSyncResult | AgentToolErrorResult }> {
    const live = findLiveSocketForWorkspace(startDir);
    if (live) {
        try {
            const client = createSocketToolClient(live.socketPath);
            const result = await client.syncProject(params, signal);
            return { mode: 'window', workspaceRoot: canonicalRealPath(live.workspacePath), result };
        } catch (error) {
            if (!(error instanceof SocketConnectError)) {
                throw error;
            }
        }
    }
    const workspaceRoot = canonicalRealPath(resolveHeadlessWorkspaceRoot(startDir));
    const result = await createHeadlessBackend(workspaceRoot).syncProject(params, signal);
    return { mode: 'headless', workspaceRoot, result };
}

async function atomicWritePreservingMode(realPath: string, content: string): Promise<void> {
    let fileMode = 0o644;
    try {
        fileMode = fs.statSync(realPath).mode & 0o777;
    } catch { /* fallback 0o644 */ }
    const dir = path.dirname(realPath);
    // Use a non-.swift suffix so an open window's **/*.swift file watcher never treats the temp file as a new source.
    const tmpPath = path.join(dir, `.vsxcode-fmt.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
    try {
        await fsp.writeFile(tmpPath, content, { encoding: 'utf8', mode: fileMode });
        try { await fsp.chmod(tmpPath, fileMode); } catch { /* ignore */ }
        await fsp.rename(tmpPath, realPath);
    } catch (error) {
        await fsp.unlink(tmpPath).catch(() => {});
        throw error;
    }
}

async function discoverGitSwiftFiles(
    workspaceRoot: string
): Promise<{ ok: true; files: Array<{ realPath: string; relPath: string }> } | { ok: false; code: 'NOT_A_GIT_REPO'; error: string }> {
    let gitTopLevel: string;
    try {
        const { stdout } = await execFile('git', ['rev-parse', '--show-toplevel'], { cwd: workspaceRoot, encoding: 'utf8' });
        gitTopLevel = canonicalRealPath(stdout.trim());
    } catch {
        return {
            ok: false,
            code: 'NOT_A_GIT_REPO',
            error: 'Not a git repository; pass --files <path...> explicitly.'
        };
    }

    const { stdout } = await execFile('git', ['status', '--porcelain', '-z', '-uall'], {
        cwd: gitTopLevel,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024
    });

    const rawPaths = parseGitPorcelainZ(stdout);
    const seen = new Set<string>();
    const files: Array<{ realPath: string; relPath: string }> = [];

    for (const relToGit of rawPaths) {
        const abs = path.resolve(gitTopLevel, relToGit);
        if (!abs.toLowerCase().endsWith('.swift')) { continue; }
        let real: string;
        try {
            real = resolveRealPath(abs);
            const stat = fs.statSync(real);
            if (!stat.isFile()) { continue; }
        } catch {
            continue;
        }
        if (!isWithinRoot(workspaceRoot, real)) { continue; }
        const relPath = toPosixRel(workspaceRoot, real);
        if (seen.has(relPath)) { continue; }
        seen.add(relPath);
        files.push({ realPath: real, relPath });
    }
    files.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return { ok: true, files };
}

function writeOut(stream: NodeJS.WritableStream, text: string): Promise<void> {
    return new Promise((resolve) => {
        if (stream.write(text)) {
            resolve();
        } else {
            stream.once('drain', resolve);
        }
    });
}

function formatCheckHuman(res: CheckCliResult): string {
    const lines: string[] = [];
    if (res.error) {
        lines.push(`Error [${res.code || 'ERROR'}]: ${res.error}`);
    }
    if (res.format) {
        if (res.format.formattedFiles.length > 0) {
            lines.push(`Formatted ${res.format.formattedFiles.length} file(s): ${res.format.formattedFiles.join(', ')}`);
        }
        for (const err of res.format.errors) {
            lines.push(`${err.file}:${err.line}:${err.column}: error: [format] ${err.message}`);
        }
    }
    if (res.diagnostics && res.diagnostics.ok) {
        for (const fileRep of res.diagnostics.files) {
            if (fileRep.warning) {
                lines.push(`${fileRep.path}: warning: ${fileRep.warning}`);
            }
            for (const d of fileRep.diagnostics) {
                lines.push(`${fileRep.path}:${d.line}:${d.column}: ${d.severity}: ${d.message}`);
                for (const note of d.notes) {
                    const loc = note.file ? `${note.file}${note.line ? `:${note.line}` : ''}: ` : '';
                    lines.push(`  ${loc}note: ${note.message}`);
                }
            }
        }
    }
    if (res.lint) {
        for (const d of res.lint.diagnostics) {
            const rule = d.rule ? `[${d.rule}] ` : '';
            lines.push(`${d.file}:${d.line}:${d.column}: ${d.severity}: ${rule}${d.message}`);
        }
    }
    if (res.build && res.build.ok) {
        lines.push(`Build (${res.build.scheme}): ${res.build.status} (${res.build.errorCount} error(s), ${res.build.warningCount} warning(s))`);
        for (const err of res.build.errors) {
            const loc = err.file ? `${err.file}${err.line ? `:${err.line}` : ''}: ` : '';
            lines.push(`  ${loc}error: ${err.message}`);
        }
    }
    for (const stale of res.staleDependents) {
        lines.push(`Warning [stale-dependent]: ${stale.reason}`);
    }
    for (const w of res.warnings) {
        lines.push(`Warning: ${w}`);
    }
    if (lines.length === 0) {
        lines.push(`OK (${res.mode}, checked ${res.files.length} file(s))`);
    }
    return lines.join('\n') + '\n';
}

function formatSyncHuman(res: SyncCliResult): string {
    if (!res.ok) {
        return `Error [${res.code || 'ERROR'}]: ${res.error || 'Sync failed'}\n`;
    }
    const lines: string[] = [];
    lines.push(`Synced ${res.projectFile} (${res.mode}, changed=${res.changed}):`);
    if (res.changes && res.changes.length > 0) {
        for (const change of res.changes) {
            lines.push(`  - ${change}`);
        }
    } else {
        lines.push('  No project file changes needed.');
    }
    for (const w of res.warnings ?? []) {
        lines.push(`Warning: ${w}`);
    }
    return lines.join('\n') + '\n';
}

export async function runCli(argv: readonly string[]): Promise<number> {
    const parsed = parseCliArgs(argv);
    if (!parsed.ok) {
        if (parsed.json) {
            await writeOut(process.stdout, JSON.stringify({ ok: false, code: 'INVALID_ARGUMENTS', error: parsed.error }) + '\n');
        } else {
            await writeOut(process.stderr, `vsxcode: ${parsed.error}\nRun 'vsxcode --help' for usage.\n`);
        }
        return 2;
    }

    if (parsed.command === 'version') {
        await writeOut(process.stdout, `${readExtensionVersion()}\n`);
        return 0;
    }

    if (parsed.command === 'help') {
        await writeOut(process.stdout, usageText());
        return 0;
    }

    if (parsed.command === 'mcp') {
        const startDir = path.resolve(parsed.workspace ?? process.cwd());
        const backend = createRoutedToolBackend(startDir, (ws) => createHeadlessBackend(ws));
        const server = startMcpStdioServer(backend, { serverVersion: readExtensionVersion() });
        let signalCode: number | undefined;
        const onSignal = (sig: NodeJS.Signals): void => {
            if (signalCode !== undefined) { return; }
            signalCode = sig === 'SIGINT' ? 130 : 143;
            void server.close();
        };
        process.on('SIGINT', onSignal);
        process.on('SIGTERM', onSignal);
        try {
            await server.done;
        } finally {
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
            process.stdin.pause();
            if (typeof (process.stdin as NodeJS.ReadStream & { unref?: () => void }).unref === 'function') {
                (process.stdin as NodeJS.ReadStream & { unref: () => void }).unref();
            }
        }
        return signalCode ?? 0;
    }

    const abort = new AbortController();
    let signalCode: number | undefined;
    const onSignal = (sig: NodeJS.Signals): void => {
        if (signalCode !== undefined) { return; }
        signalCode = sig === 'SIGINT' ? 130 : 143;
        abort.abort();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    try {
        if (parsed.command === 'sync') {
            const startDir = path.resolve(parsed.workspace ?? process.cwd());
            const routed = await routeSyncCall(
                startDir,
                { projectFile: parsed.projectFile, pruneMissing: parsed.pruneMissing },
                abort.signal
            );
            if (signalCode !== undefined) {
                return signalCode;
            }
            if (!routed.result.ok) {
                const payload: SyncCliResult = {
                    ok: false,
                    mode: routed.mode,
                    workspacePath: routed.workspaceRoot,
                    code: routed.result.code,
                    error: routed.result.error
                };
                if (parsed.json) {
                    await writeOut(process.stdout, JSON.stringify(payload) + '\n');
                } else {
                    await writeOut(process.stderr, formatSyncHuman(payload));
                }
                return 2;
            }
            const warnings: string[] = [];
            if (!parsed.pruneMissing && routed.result.swift.staleFound > 0) {
                warnings.push(
                    `Found ${routed.result.swift.staleFound} stale Swift file reference(s) in ${routed.result.projectFile}; re-run with --prune-missing to remove them.`
                );
            }
            const payload: SyncCliResult = {
                ok: true,
                mode: routed.mode,
                workspacePath: routed.workspaceRoot,
                projectFile: routed.result.projectFile,
                format: routed.result.format,
                swift: routed.result.swift,
                dataModels: routed.result.dataModels,
                changes: routed.result.changes,
                changed: routed.result.changed,
                warnings
            };
            if (parsed.json) {
                await writeOut(process.stdout, JSON.stringify(payload) + '\n');
            } else {
                await writeOut(process.stdout, formatSyncHuman(payload));
            }
            return 0;
        }

        // ── `vsxcode check` ───────────────────────────────────────────────
        const startDir = path.resolve(parsed.workspace ?? process.cwd());
        const liveInitial = findLiveSocketForWorkspace(startDir);
        let mode: 'window' | 'headless' = liveInitial ? 'window' : 'headless';
        let workspaceRoot = canonicalRealPath(
            liveInitial ? liveInitial.workspacePath : resolveHeadlessWorkspaceRoot(startDir)
        );

        const warnings: string[] = [];
        let staleDependents: StaleDependentWarning[] = [];
        let formatResult: FormatCheckResult | undefined;
        let diagnosticsResult: DiagnosticsResult | null = null;
        let lintResult: LintCheckResult | undefined;
        let buildResult: BuildToolResult | undefined;
        let resolvedRelFiles: string[] = [];
        let hasCheckFailure = false;

        const emitResult = async (exitCode: number, code?: string, error?: string): Promise<number> => {
            const payload: CheckCliResult = {
                ok: exitCode === 0,
                mode,
                workspacePath: workspaceRoot,
                files: resolvedRelFiles,
                ...(formatResult ? { format: formatResult } : {}),
                diagnostics: diagnosticsResult,
                ...(lintResult ? { lint: lintResult } : {}),
                ...(buildResult ? { build: buildResult } : {}),
                staleDependents,
                warnings,
                ...(code ? { code } : {}),
                ...(error ? { error } : {})
            };
            if (parsed.json) {
                await writeOut(process.stdout, JSON.stringify(payload) + '\n');
            } else {
                const stream = exitCode === 0 ? process.stdout : process.stderr;
                await writeOut(stream, formatCheckHuman(payload));
            }
            return exitCode;
        };

        // Validate containment and existence before --format mutates disk.
        let targetFiles: Array<{ realPath: string; relPath: string }> = [];
        if (parsed.files !== undefined) {
            const baseDir = parsed.workspace !== undefined ? workspaceRoot : process.cwd();
            const seen = new Set<string>();
            for (const raw of parsed.files) {
                const abs = path.isAbsolute(raw) ? raw : path.resolve(baseDir, raw);
                let real: string;
                try {
                    real = resolveRealPath(abs);
                } catch (err) {
                    return emitResult(2, 'WORKSPACE_ESCAPE', (err as Error).message);
                }
                if (!isWithinRoot(workspaceRoot, real)) {
                    return emitResult(2, 'WORKSPACE_ESCAPE', `File "${raw}" resolves outside workspace (${workspaceRoot})`);
                }
                let stat: fs.Stats;
                try {
                    stat = await fsp.stat(real);
                } catch {
                    return emitResult(2, 'FILE_NOT_FOUND', `File not found on disk: ${raw}`);
                }
                if (!stat.isFile()) {
                    return emitResult(2, 'FILE_NOT_FOUND', `Path is not a file: ${raw}`);
                }
                const relPath = toPosixRel(workspaceRoot, real);
                if (!seen.has(relPath)) {
                    seen.add(relPath);
                    targetFiles.push({ realPath: real, relPath });
                }
            }
        } else {
            const discovered = await discoverGitSwiftFiles(workspaceRoot);
            if (!discovered.ok) {
                return emitResult(2, discovered.code, discovered.error);
            }
            targetFiles = discovered.files;
        }
        resolvedRelFiles = targetFiles.map((f) => f.relPath);

        if (signalCode !== undefined) {
            return signalCode;
        }

        let swiftFormatBin: string | null = null;
        let swiftFormatConfigPath: string | null = null;
        const ensureSwiftFormat = async (): Promise<string | null> => {
            if (swiftFormatBin !== null) { return swiftFormatBin; }
            const customPath = process.env.VSXCODE_SWIFT_FORMAT_PATH ?? '';
            swiftFormatBin = await findSwiftFormatBinary(customPath);
            swiftFormatConfigPath = resolveEffectiveFormatConfigPath(workspaceRoot);
            return swiftFormatBin;
        };

        if (parsed.format && targetFiles.length > 0) {
            const bin = await ensureSwiftFormat();
            if (!bin) {
                return emitResult(2, 'SWIFT_FORMAT_NOT_FOUND', 'swift-format binary not found (install Xcode/Swift toolchain or swift-format).');
            }
            const formattedFiles: string[] = [];
            const unchangedFiles: string[] = [];
            const errors: Array<{ file: string; line: number; column: number; message: string }> = [];

            for (const entry of targetFiles) {
                if (abort.signal.aborted) { return signalCode ?? 130; }
                const sfArgs = ['format', '--no-color-diagnostics'];
                if (swiftFormatConfigPath) {
                    sfArgs.push('--configuration', swiftFormatConfigPath);
                }
                sfArgs.push(entry.realPath);

                const run = await runCancellableProcess(bin, sfArgs, workspaceRoot, abort.signal);
                if (run.cancelled || signalCode !== undefined) { return signalCode ?? 130; }
                if (run.exitCode === 0) {
                    const original = await fsp.readFile(entry.realPath, 'utf8');
                    if (run.stdout !== original) {
                        await atomicWritePreservingMode(entry.realPath, run.stdout);
                        formattedFiles.push(entry.relPath);
                    } else {
                        unchangedFiles.push(entry.relPath);
                    }
                } else {
                    const parsedErr = parseSwiftFormatStderr(run.stderr, workspaceRoot);
                    if (parsedErr.diagnostics.length === 0) {
                        formatResult = {
                            binaryPath: bin,
                            configPath: swiftFormatConfigPath,
                            formattedFiles,
                            unchangedFiles,
                            errors
                        };
                        return emitResult(
                            2,
                            'SWIFT_FORMAT_ERROR',
                            parsedErr.unparsedError || `swift-format format exited with code ${run.exitCode}`
                        );
                    }
                    for (const d of parsedErr.diagnostics) {
                        errors.push({ file: d.file, line: d.line, column: d.column, message: d.message });
                    }
                    hasCheckFailure = true;
                }
            }
            formatResult = {
                binaryPath: bin,
                configPath: swiftFormatConfigPath,
                formattedFiles,
                unchangedFiles,
                errors
            };
        }

        if (targetFiles.length > 0) {
            const diagArgs: Record<string, unknown> = {
                files: targetFiles.map((f) => f.realPath),
                ...(parsed.allowColdCache ? { allowColdCache: true } : {})
            };
            const routed = await routeToolCall(startDir, 'diagnostics', diagArgs, abort.signal);
            mode = routed.mode;
            workspaceRoot = routed.workspaceRoot;
            if (signalCode !== undefined) { return signalCode; }

            const diagRes = routed.result as DiagnosticsResult;
            diagnosticsResult = diagRes;
            if (!diagRes.ok) {
                return emitResult(2, diagRes.code, diagRes.error);
            }
            if (!parsed.allowColdCache && diagRes.engine === 'swiftc-frontend' && diagRes.cacheState === 'cold' && diagRes.files.length === 0) {
                const coldHint = diagRes.warnings.find((w) => w.toLowerCase().includes('module cache'));
                return emitResult(
                    2,
                    'COLD_MODULE_CACHE',
                    coldHint || 'Headless Swift module cache is cold. Open this workspace in VS Code or re-run with --allow-cold-cache once.'
                );
            }
            staleDependents = diagRes.staleDependents;
            warnings.push(...diagRes.warnings);

            const hasFileError = diagRes.files.some((f) => f.diagnostics.some((d) => d.severity === 'error'));
            const hasGlobalCompilerError = diagRes.warnings.some((w) => w.startsWith('error: '));
            if (hasFileError || hasGlobalCompilerError) {
                hasCheckFailure = true;
            }
        }

        if (parsed.lint && targetFiles.length > 0) {
            const bin = await ensureSwiftFormat();
            if (!bin) {
                return emitResult(2, 'SWIFT_FORMAT_NOT_FOUND', 'swift-format binary not found (install Xcode/Swift toolchain or swift-format).');
            }
            const sfArgs = ['lint', '--no-color-diagnostics'];
            if (swiftFormatConfigPath) {
                sfArgs.push('--configuration', swiftFormatConfigPath);
            }
            for (const entry of targetFiles) {
                sfArgs.push(entry.realPath);
            }
            const run = await runCancellableProcess(bin, sfArgs, workspaceRoot, abort.signal);
            if (run.cancelled || signalCode !== undefined) { return signalCode ?? 130; }

            const parsedLint = parseSwiftFormatStderr(run.stderr, workspaceRoot);
            if (run.exitCode !== 0 && parsedLint.diagnostics.length === 0) {
                return emitResult(
                    2,
                    'SWIFT_FORMAT_ERROR',
                    parsedLint.unparsedError || `swift-format lint exited with code ${run.exitCode}`
                );
            }
            const warningCount = parsedLint.diagnostics.filter((d) => d.severity === 'warning').length;
            const errorCount = parsedLint.diagnostics.filter((d) => d.severity === 'error').length;
            lintResult = {
                binaryPath: bin,
                configPath: swiftFormatConfigPath,
                warningCount,
                errorCount,
                diagnostics: parsedLint.diagnostics
            };
            if (parsedLint.diagnostics.length > 0) {
                hasCheckFailure = true;
            }
        }

        // --build runs even when 0 Swift files are modified.
        if (parsed.build) {
            const routed = await routeToolCall(startDir, 'build', {}, abort.signal);
            mode = routed.mode;
            workspaceRoot = routed.workspaceRoot;
            if (signalCode !== undefined) { return signalCode; }

            const bRes = routed.result as BuildToolResult;
            buildResult = bRes;
            if (!bRes.ok) {
                return emitResult(2, bRes.code, bRes.error);
            }
            if (bRes.status === 'cancelled') {
                return emitResult(2, 'CANCELLED', 'Build was cancelled');
            }
            if (bRes.status === 'failed') {
                hasCheckFailure = true;
            }
        }

        if (targetFiles.length === 0 && !parsed.build) {
            warnings.push('No modified or untracked Swift files to check.');
        }

        return emitResult(hasCheckFailure ? 1 : 0);
    } finally {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
    }
}

if (require.main === module) {
    runCli(process.argv.slice(2)).then(
        (code) => { process.exitCode = code; },
        async (error) => {
            await writeOut(process.stderr, `vsxcode: ${(error as Error)?.message || String(error)}\n`);
            process.exitCode = 2;
        }
    );
}
