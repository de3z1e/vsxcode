// Workspace-routed local Unix-socket RPC bridge (pure Node net/fs/os, zero vscode imports).
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { workspaceKey } from '../utils/coreDataCodegen';
import { projectBundleNames } from '../utils/projectFile';
import { isAgentToolName, toolError } from './tools';
import type { AgentToolBackend, AgentToolName, AgentToolResult, SyncRpcParams } from './tools';
import type { ProjectSyncResult } from './projectOps';

export const SOCKET_SCHEMA_VERSION = 1 as const;
/** macOS sockaddr_un.sun_path hard limit including trailing NUL byte. */
export const MACOS_SUN_PATH_LIMIT = 104;

const TEMP_DIR_PREFIX = 'vsxcode-mcp-';
const TEMP_DIR_RE = /^vsxcode-mcp-([1-9]\d*)-[A-Za-z0-9]{6}$/;
const SOCKET_FILENAME = 'mcp.sock';

export interface SocketDiscoveryRecord {
    schemaVersion: typeof SOCKET_SCHEMA_VERSION;
    workspacePath: string;
    pid: number;
    socketPath: string;
    extensionVersion: string;
    startedAt: string;
}

export interface LiveWorkspaceSocket {
    workspacePath: string;
    socketPath: string;
    pid: number;
    discoveryPath: string;
    extensionVersion: string;
}

export interface SocketBridgeOptions {
    /** Override discovery folder (defaults to `VSXCODE_SOCKETS_DIR` or `~/Library/Developer/VSCode/Sockets`). */
    socketsDir?: string;
    /** Override temp directory for socket creation/sweeping (defaults to `os.tmpdir()` with `/tmp` fallback). */
    tempDir?: string;
    extensionVersion?: string;
    /** Optional PID liveness predicate for deterministic tests. */
    isRunning?: (pid: number) => boolean;
}

export interface WorkspaceSocketServer {
    readonly workspacePath: string;
    readonly socketPath: string;
    readonly discoveryPath: string;
    readonly pid: number;
    dispose(): Promise<void>;
}

/** Error raised ONLY when initial socket connect fails before transmitting the RPC request. */
export class SocketConnectError extends Error {
    readonly code?: string;
    constructor(message: string, code?: string) {
        super(message);
        this.name = 'SocketConnectError';
        this.code = code;
    }
}

export function defaultSocketsDir(override?: string): string {
    return override ?? process.env.VSXCODE_SOCKETS_DIR ?? path.join(os.homedir(), 'Library', 'Developer', 'VSCode', 'Sockets');
}

export function isPidRunning(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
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

function isValidDiscoveryRecord(value: unknown): value is SocketDiscoveryRecord {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const rec = value as Record<string, unknown>;
    return rec.schemaVersion === SOCKET_SCHEMA_VERSION
        && typeof rec.workspacePath === 'string' && rec.workspacePath.length > 0
        && typeof rec.socketPath === 'string' && rec.socketPath.length > 0
        && typeof rec.pid === 'number' && Number.isSafeInteger(rec.pid) && rec.pid > 0
        && typeof rec.extensionVersion === 'string'
        && typeof rec.startedAt === 'string';
}

function tryReadDiscoveryRecord(filePath: string): SocketDiscoveryRecord | undefined {
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return isValidDiscoveryRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

/** Removes dead-PID discovery JSONs and matching temp dirs while sparing live PIDs and unrelated entries. */
export function sweepStaleSockets(options: SocketBridgeOptions = {}): {
    removedDiscoveries: string[];
    removedTempDirs: string[];
} {
    const socketsDir = defaultSocketsDir(options.socketsDir);
    const alive = options.isRunning ?? isPidRunning;
    const removedDiscoveries: string[] = [];
    const removedTempDirs: string[] = [];

    let discoveryEntries: fs.Dirent[] = [];
    try {
        discoveryEntries = fs.readdirSync(socketsDir, { withFileTypes: true });
    } catch {
        // Directory does not exist yet.
    }
    for (const entry of discoveryEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) {
            continue;
        }
        const filePath = path.join(socketsDir, entry.name);
        const record = tryReadDiscoveryRecord(filePath);
        if (!record) {
            continue;
        }
        if (record.pid === process.pid || alive(record.pid)) {
            continue;
        }
        try {
            fs.unlinkSync(filePath);
            removedDiscoveries.push(filePath);
        } catch {
            // Concurrent sweep already removed it.
        }
        const socketDir = path.dirname(record.socketPath);
        const dirMatch = TEMP_DIR_RE.exec(path.basename(socketDir));
        if (dirMatch && Number(dirMatch[1]) === record.pid) {
            try {
                fs.rmSync(socketDir, { recursive: true, force: true });
                removedTempDirs.push(socketDir);
            } catch {
                // Best-effort cleanup.
            }
        }
    }

    const tempBases = new Set<string>();
    if (options.tempDir) {
        tempBases.add(options.tempDir);
    } else {
        tempBases.add(os.tmpdir());
        tempBases.add('/tmp');
    }
    for (const base of tempBases) {
        let entries: fs.Dirent[] = [];
        try {
            entries = fs.readdirSync(base, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                continue;
            }
            const match = TEMP_DIR_RE.exec(entry.name);
            if (!match) {
                continue;
            }
            const pid = Number(match[1]);
            if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || alive(pid)) {
                continue;
            }
            const dirPath = path.join(base, entry.name);
            try {
                fs.rmSync(dirPath, { recursive: true, force: true });
                removedTempDirs.push(dirPath);
            } catch {
                // Best-effort cleanup.
            }
        }
    }

    return { removedDiscoveries, removedTempDirs };
}

function chooseSocketTempBase(preferredTempDir?: string): string {
    const candidate = preferredTempDir ?? os.tmpdir();
    const worstCase = path.join(candidate, `${TEMP_DIR_PREFIX}${process.pid}-XXXXXX`, SOCKET_FILENAME);
    if (Buffer.byteLength(worstCase, 'utf8') < MACOS_SUN_PATH_LIMIT) {
        return candidate;
    }
    return '/tmp';
}

function writeDiscoveryAtomic(discoveryPath: string, record: SocketDiscoveryRecord): void {
    const dir = path.dirname(discoveryPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ }
    const tmpPath = `${discoveryPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmpPath, 0o600); } catch { /* ignore */ }
    fs.renameSync(tmpPath, discoveryPath);
}

export async function startWorkspaceSocketServer(
    workspacePath: string,
    backend: AgentToolBackend,
    options: SocketBridgeOptions = {}
): Promise<WorkspaceSocketServer> {
    sweepStaleSockets(options);

    const canonicalWorkspace = canonicalRealPath(workspacePath);
    const socketsDir = defaultSocketsDir(options.socketsDir);
    const discoveryPath = path.join(socketsDir, `${workspaceKey(canonicalWorkspace)}.json`);
    const socketBase = chooseSocketTempBase(options.tempDir);
    const socketDir = fs.mkdtempSync(path.join(socketBase, `${TEMP_DIR_PREFIX}${process.pid}-`));
    try { fs.chmodSync(socketDir, 0o700); } catch { /* ignore */ }
    const socketPath = path.join(socketDir, SOCKET_FILENAME);

    if (Buffer.byteLength(socketPath, 'utf8') >= MACOS_SUN_PATH_LIMIT) {
        fs.rmSync(socketDir, { recursive: true, force: true });
        throw new Error(`Socket path exceeds macOS ${MACOS_SUN_PATH_LIMIT}-byte limit: ${socketPath}`);
    }

    const activeSockets = new Set<net.Socket>();
    const allInFlight = new Set<AbortController>();
    const activePromises = new Set<Promise<void>>();
    let disposing = false;

    const trackPromise = (promise: Promise<void>): void => {
        activePromises.add(promise);
        void promise.finally(() => {
            activePromises.delete(promise);
        });
    };

    const server = net.createServer((socket) => {
        if (disposing) {
            socket.destroy();
            return;
        }
        activeSockets.add(socket);
        const decoder = new StringDecoder('utf8');
        const perConnControllers = new Map<string, AbortController>();
        let buf = '';

        const safeWrite = (payload: Record<string, unknown>): void => {
            if (!socket.destroyed && socket.writable) {
                try {
                    socket.write(`${JSON.stringify(payload)}\n`);
                } catch { /* socket closed */ }
            }
        };

        const handleMessage = (line: string): void => {
            if (disposing || line.trim().length === 0) { return; }
            let msg: Record<string, unknown>;
            try {
                const parsed = JSON.parse(line);
                if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                    safeWrite({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
                    return;
                }
                msg = parsed as Record<string, unknown>;
            } catch {
                safeWrite({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
                return;
            }

            const method = msg.method;
            const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
            const id = msg.id as string | number | null | undefined;
            const params = (typeof msg.params === 'object' && msg.params !== null && !Array.isArray(msg.params))
                ? (msg.params as Record<string, unknown>)
                : {};

            if (!hasId) {
                if (method === '$/cancelRequest' && (typeof params.id === 'string' || typeof params.id === 'number')) {
                    const key = `${typeof params.id}:${String(params.id)}`;
                    perConnControllers.get(key)?.abort();
                }
                return;
            }

            const reqKey = `${typeof id}:${String(id)}`;
            const controller = new AbortController();
            perConnControllers.set(reqKey, controller);
            allInFlight.add(controller);

            const finish = (result: unknown): void => {
                if (perConnControllers.get(reqKey) === controller) {
                    perConnControllers.delete(reqKey);
                }
                allInFlight.delete(controller);
                if (!controller.signal.aborted && !socket.destroyed) {
                    safeWrite({ jsonrpc: '2.0', id, result });
                }
            };

            if (method === 'tools/call') {
                const name = params.name;
                const args = (typeof params.arguments === 'object' && params.arguments !== null && !Array.isArray(params.arguments))
                    ? (params.arguments as Record<string, unknown>)
                    : {};
                if (typeof name !== 'string' || !isAgentToolName(name)) {
                    finish(toolError('UNKNOWN_TOOL', `Unknown VSXcode tool "${String(name)}"`));
                    return;
                }
                trackPromise(
                    Promise.resolve()
                        .then(() => {
                            if (controller.signal.aborted) {
                                return toolError('CANCELLED', 'Request was cancelled');
                            }
                            return backend.callTool(name, args, controller.signal);
                        })
                        .then(
                            (res) => finish(res),
                            (err) => finish(toolError('INTERNAL_ERROR', err instanceof Error ? err.message : String(err)))
                        )
                );
                return;
            }

            if (method === 'vsxcode/sync') {
                const syncParams: SyncRpcParams = {
                    ...(typeof params.projectFile === 'string' ? { projectFile: params.projectFile } : {}),
                    ...(typeof params.pruneMissing === 'boolean' ? { pruneMissing: params.pruneMissing } : {})
                };
                trackPromise(
                    Promise.resolve()
                        .then(() => {
                            if (controller.signal.aborted) {
                                return toolError('CANCELLED', 'Request was cancelled');
                            }
                            return backend.syncProject(syncParams, controller.signal);
                        })
                        .then(
                            (res) => finish(res),
                            (err) => finish(toolError('INTERNAL_ERROR', err instanceof Error ? err.message : String(err)))
                        )
                );
                return;
            }

            perConnControllers.delete(reqKey);
            allInFlight.delete(controller);
            safeWrite({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
        };

        socket.on('data', (chunk: Buffer) => {
            buf += decoder.write(chunk);
            let nl = buf.indexOf('\n');
            while (nl !== -1) {
                const line = buf.slice(0, nl).replace(/\r$/, '');
                buf = buf.slice(nl + 1);
                handleMessage(line);
                nl = buf.indexOf('\n');
            }
        });

        const abortConn = (): void => {
            activeSockets.delete(socket);
            for (const ctrl of perConnControllers.values()) {
                ctrl.abort();
                allInFlight.delete(ctrl);
            }
            perConnControllers.clear();
        };

        socket.on('close', abortConn);
        socket.on('error', abortConn);
    });

    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(socketPath, () => {
                server.off('error', reject);
                server.on('error', () => { /* keep runtime listener attached to prevent unhandled EMFILE/socket errors */ });
                resolve();
            });
        });
        fs.chmodSync(socketPath, 0o600);
        const record: SocketDiscoveryRecord = {
            schemaVersion: SOCKET_SCHEMA_VERSION,
            workspacePath: canonicalWorkspace,
            pid: process.pid,
            socketPath,
            extensionVersion: options.extensionVersion ?? '4.2.0',
            startedAt: new Date().toISOString()
        };
        writeDiscoveryAtomic(discoveryPath, record);
    } catch (error) {
        try { server.close(); } catch { /* ignore */ }
        try { fs.rmSync(socketDir, { recursive: true, force: true }); } catch { /* ignore */ }
        throw error;
    }

    let disposePromise: Promise<void> | undefined;
    const dispose = (): Promise<void> => {
        if (disposePromise) {
            return disposePromise;
        }
        disposing = true;
        for (const ctrl of allInFlight) {
            ctrl.abort();
        }
        allInFlight.clear();
        for (const sock of activeSockets) {
            sock.destroy();
        }
        activeSockets.clear();
        disposePromise = (async () => {
            await new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
            // Remove discovery JSON ONLY if we still own it (never clobber a newer window for the same workspace).
            const current = tryReadDiscoveryRecord(discoveryPath);
            if (current && current.pid === process.pid && current.socketPath === socketPath) {
                try { fs.unlinkSync(discoveryPath); } catch { /* already removed */ }
            }
            try { fs.rmSync(socketDir, { recursive: true, force: true }); } catch { /* ignore */ }
            if (activePromises.size > 0) {
                await Promise.allSettled([...activePromises]);
            }
        })();
        return disposePromise;
    };

    return {
        workspacePath: canonicalWorkspace,
        socketPath,
        discoveryPath,
        pid: process.pid,
        dispose
    };
}

/** Finds the nearest ancestor workspace's live socket, sweeping any dead-PID discovery files encountered. */
export function findLiveSocketForWorkspace(
    startDir: string,
    options: SocketBridgeOptions = {}
): LiveWorkspaceSocket | undefined {
    const socketsDir = defaultSocketsDir(options.socketsDir);
    const alive = options.isRunning ?? isPidRunning;
    let probe = canonicalRealPath(startDir);
    try {
        if (fs.existsSync(probe) && !fs.statSync(probe).isDirectory()) {
            probe = path.dirname(probe);
        }
    } catch { /* treat probe as dir */ }

    for (;;) {
        const discoveryPath = path.join(socketsDir, `${workspaceKey(probe)}.json`);
        const record = tryReadDiscoveryRecord(discoveryPath);
        if (record && canonicalRealPath(record.workspacePath) === probe) {
            if (!alive(record.pid)) {
                try { fs.unlinkSync(discoveryPath); } catch { /* ignore */ }
                const socketDir = path.dirname(record.socketPath);
                const dirMatch = TEMP_DIR_RE.exec(path.basename(socketDir));
                if (dirMatch && Number(dirMatch[1]) === record.pid) {
                    try { fs.rmSync(socketDir, { recursive: true, force: true }); } catch { /* ignore */ }
                }
            } else if (fs.existsSync(record.socketPath)) {
                return {
                    workspacePath: record.workspacePath,
                    socketPath: record.socketPath,
                    pid: record.pid,
                    discoveryPath,
                    extensionVersion: record.extensionVersion
                };
            }
        }
        const parent = path.dirname(probe);
        if (parent === probe) {
            break;
        }
        probe = parent;
    }
    return undefined;
}

/** Returns the nearest ancestor folder containing an `.xcodeproj` bundle, or `startDir` if none exists. */
export function resolveHeadlessWorkspaceRoot(startDir: string): string {
    const canonicalStart = canonicalRealPath(startDir);
    let probe = canonicalStart;
    try {
        if (fs.existsSync(probe) && !fs.statSync(probe).isDirectory()) {
            probe = path.dirname(probe);
        }
    } catch { /* ignore */ }
    const startAsDir = probe;

    for (;;) {
        if (projectBundleNames(probe).length > 0) {
            return probe;
        }
        const parent = path.dirname(probe);
        if (parent === probe) {
            break;
        }
        probe = parent;
    }
    return startAsDir;
}

let nextRpcId = 1;

function sendSocketRpc<T>(
    socketPath: string,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        if (signal?.aborted) {
            resolve(toolError('CANCELLED', 'Request was cancelled before connecting') as unknown as T);
            return;
        }

        const id = nextRpcId++;
        const socket = net.createConnection(socketPath);
        const decoder = new StringDecoder('utf8');
        let buf = '';
        let sent = false;
        let settled = false;

        const cleanup = (): void => {
            signal?.removeEventListener('abort', onAbort);
        };

        const doneResolve = (value: T): void => {
            if (settled) { return; }
            settled = true;
            cleanup();
            socket.end();
            resolve(value);
        };

        const doneReject = (error: Error): void => {
            if (settled) { return; }
            settled = true;
            cleanup();
            socket.destroy();
            reject(error);
        };

        const onAbort = (): void => {
            if (settled) { return; }
            if (sent && !socket.destroyed && socket.writable) {
                try {
                    socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })}\n`);
                } catch { /* ignore */ }
            }
            doneResolve(toolError('CANCELLED', 'Request was cancelled') as unknown as T);
        };

        signal?.addEventListener('abort', onAbort, { once: true });

        socket.on('connect', () => {
            if (settled) {
                socket.destroy();
                return;
            }
            const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
            sent = true;
            socket.write(payload);
        });

        socket.on('data', (chunk: Buffer) => {
            buf += decoder.write(chunk);
            let nl = buf.indexOf('\n');
            while (nl !== -1) {
                const line = buf.slice(0, nl).replace(/\r$/, '').trim();
                buf = buf.slice(nl + 1);
                if (line.length > 0) {
                    try {
                        const parsed = JSON.parse(line) as { id?: unknown; result?: unknown; error?: { message?: string } };
                        if (parsed.id === id) {
                            if (parsed.error) {
                                doneResolve(toolError('INTERNAL_ERROR', parsed.error.message ?? 'Socket RPC error') as unknown as T);
                            } else {
                                doneResolve(parsed.result as T);
                            }
                            return;
                        }
                    } catch {
                        doneResolve(toolError('INTERNAL_ERROR', 'Malformed response from workspace socket') as unknown as T);
                        return;
                    }
                }
                nl = buf.indexOf('\n');
            }
        });

        socket.on('error', (error: NodeJS.ErrnoException) => {
            if (!sent) {
                doneReject(new SocketConnectError(error.message, error.code));
                return;
            }
            doneResolve(toolError('SOCKET_DISCONNECTED', `Live VSXcode window socket disconnected: ${error.message}`) as unknown as T);
        });

        socket.on('close', () => {
            if (!settled) {
                if (!sent) {
                    doneReject(new SocketConnectError('Socket closed before request was transmitted'));
                } else {
                    doneResolve(toolError('SOCKET_DISCONNECTED', 'Live VSXcode window closed before completing the request') as unknown as T);
                }
            }
        });
    });
}

export function createSocketToolClient(socketPath: string): AgentToolBackend {
    return {
        callTool(name: AgentToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<AgentToolResult> {
            return sendSocketRpc<AgentToolResult>(socketPath, 'tools/call', { name, arguments: args }, signal);
        },
        syncProject(params: SyncRpcParams, signal?: AbortSignal): Promise<ProjectSyncResult | ReturnType<typeof toolError>> {
            return sendSocketRpc<ProjectSyncResult | ReturnType<typeof toolError>>(
                socketPath,
                'vsxcode/sync',
                params as Record<string, unknown>,
                signal
            );
        }
    };
}

/** Routes calls to a live window socket, falling back to headless only if no socket connects before transmission. */
export function createRoutedToolBackend(
    startDir: string,
    headlessFactory: (workspaceRoot: string) => AgentToolBackend,
    options: SocketBridgeOptions = {}
): AgentToolBackend {
    let cachedHeadlessRoot: string | undefined;
    let cachedHeadless: AgentToolBackend | undefined;

    const getHeadless = (): AgentToolBackend => {
        const root = resolveHeadlessWorkspaceRoot(startDir);
        if (!cachedHeadless || cachedHeadlessRoot !== root) {
            cachedHeadlessRoot = root;
            cachedHeadless = headlessFactory(root);
        }
        return cachedHeadless;
    };

    return {
        async callTool(name: AgentToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<AgentToolResult> {
            const live = findLiveSocketForWorkspace(startDir, options);
            if (live) {
                try {
                    return await createSocketToolClient(live.socketPath).callTool(name, args, signal);
                } catch (error) {
                    if (!(error instanceof SocketConnectError)) {
                        throw error;
                    }
                    // Window closed between discovery and connect before request transmission: fall back to headless.
                }
            }
            return getHeadless().callTool(name, args, signal);
        },
        async syncProject(params: SyncRpcParams, signal?: AbortSignal): Promise<ProjectSyncResult | ReturnType<typeof toolError>> {
            const live = findLiveSocketForWorkspace(startDir, options);
            if (live) {
                try {
                    return await createSocketToolClient(live.socketPath).syncProject(params, signal);
                } catch (error) {
                    if (!(error instanceof SocketConnectError)) {
                        throw error;
                    }
                }
            }
            return getHeadless().syncProject(params, signal);
        }
    };
}
