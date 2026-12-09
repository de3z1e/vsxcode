// Upgrade-proof POSIX launcher shim for the VSXcode CLI (zero vscode, zero parser/buildServer imports).
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';

const BIN_SEGMENTS = ['Library', 'Developer', 'VSCode', 'bin'];
const DEFAULT_NODE_CANDIDATES: readonly string[] = [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node'
];
const MIN_NODE_MAJOR = 22;

const writeChains = new Map<string, Promise<void>>();

export function posixSingleQuote(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}

export function defaultLauncherBinDir(override?: string): string {
    return override ?? process.env.VSXCODE_BIN_DIR ?? path.join(os.homedir(), ...BIN_SEGMENTS);
}

export function defaultLauncherPath(binDirOverride?: string): string {
    return path.join(defaultLauncherBinDir(binDirOverride), 'vsxcode');
}

export interface LauncherScriptOptions {
    cliScriptPath: string;
    vscodeExecPath: string;
    extensionVersion: string;
    /** Explicit fallback Node binaries checked after `command -v node`; defaults to Homebrew + /usr/local/bin. */
    nodeCandidates?: readonly string[];
}

export function buildLauncherScript(options: LauncherScriptOptions): string {
    const cliQuoted = posixSingleQuote(options.cliScriptPath);
    const execQuoted = posixSingleQuote(options.vscodeExecPath);
    const safeVersion = options.extensionVersion.replace(/[\r\n]/g, ' ');
    const candidates = options.nodeCandidates ?? DEFAULT_NODE_CANDIDATES;

    const candidateLines = candidates.length > 0
        ? [
            `for _candidate in ${candidates.map(posixSingleQuote).join(' ')}; do`,
            '    if _vsxcode_node_ok "$_candidate"; then',
            '        exec "$_candidate" "$CLI_SCRIPT" "$@"',
            '    fi',
            'done',
            ''
        ]
        : [];

    return [
        '#!/bin/sh',
        `# VSXcode CLI launcher shim (extension v${safeVersion})`,
        '# Updated automatically on VSXcode activation so external agents survive extension upgrades.',
        'set -eu',
        '',
        `CLI_SCRIPT=${cliQuoted}`,
        `VSCODE_EXEC=${execQuoted}`,
        '',
        '_vsxcode_node_ok() {',
        '    [ -x "$1" ] || return 1',
        '    _major=$("$1" -p \'process.versions.node.split(".")[0]\' 2>/dev/null || true)',
        '    case "$_major" in',
        '        \'\'|*[!0-9]*) return 1 ;;',
        '    esac',
        `    [ "$_major" -ge ${MIN_NODE_MAJOR} ]`,
        '}',
        '',
        '_found=$(command -v node 2>/dev/null || true)',
        'if [ -n "$_found" ] && _vsxcode_node_ok "$_found"; then',
        '    exec "$_found" "$CLI_SCRIPT" "$@"',
        'fi',
        '',
        ...candidateLines,
        'if [ -x "$VSCODE_EXEC" ]; then',
        '    ELECTRON_RUN_AS_NODE=1 exec "$VSCODE_EXEC" "$CLI_SCRIPT" "$@"',
        'fi',
        '',
        `printf '%s\\n' "vsxcode: requires Node >= ${MIN_NODE_MAJOR} or a valid VS Code runtime." >&2`,
        'exit 127',
        ''
    ].join('\n');
}

export interface EnsureLauncherOptions extends LauncherScriptOptions {
    binDir?: string;
}

export interface EnsureLauncherResult {
    launcherPath: string;
    updated: boolean;
}

export async function ensureLauncherShim(options: EnsureLauncherOptions): Promise<EnsureLauncherResult> {
    const launcherPath = defaultLauncherPath(options.binDir);
    const binDir = path.dirname(launcherPath);
    const script = buildLauncherScript(options);

    const previous = writeChains.get(launcherPath) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => next);
    writeChains.set(launcherPath, tail);

    await previous;
    try {
        try {
            const [existing, stat] = await Promise.all([
                fsp.readFile(launcherPath, 'utf8'),
                fsp.stat(launcherPath)
            ]);
            if (existing === script && (stat.mode & 0o777) === 0o755) {
                return { launcherPath, updated: false };
            }
        } catch {
            // File does not exist yet or cannot be read; write fresh.
        }

        await fsp.mkdir(binDir, { recursive: true, mode: 0o755 });
        try { await fsp.chmod(binDir, 0o755); } catch { /* ignore */ }
        const tmpPath = `${launcherPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        try {
            await fsp.writeFile(tmpPath, script, { encoding: 'utf8', mode: 0o755 });
            try { await fsp.chmod(tmpPath, 0o755); } catch { /* ignore */ }
            await fsp.rename(tmpPath, launcherPath);
        } catch (error) {
            await fsp.unlink(tmpPath).catch(() => {});
            throw error;
        }
        return { launcherPath, updated: true };
    } finally {
        release();
        if (writeChains.get(launcherPath) === tail) {
            writeChains.delete(launcherPath);
        }
    }
}
