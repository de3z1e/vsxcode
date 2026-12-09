// Cursor IDE MCP auto-registration (zero parser/buildServer imports).
import * as fs from 'fs';

export const CURSOR_MCP_SERVER_NAME = 'vsxcode';

export interface CursorMcpServerConfig {
    name: string;
    server: {
        command: string;
        args: string[];
        env: Record<string, string>;
    };
}

export interface CursorMcpApi {
    registerServer(config: CursorMcpServerConfig): unknown;
    unregisterServer(name: string): unknown;
}

/** Requires object types on cursor/mcp so function-Proxy hosts are rejected. */
export function getCursorMcpApi(vscodeApi: unknown): CursorMcpApi | undefined {
    if (vscodeApi === null || (typeof vscodeApi !== 'object' && typeof vscodeApi !== 'function')) {
        return undefined;
    }
    const cursor = (vscodeApi as { cursor?: unknown }).cursor;
    if (typeof cursor !== 'object' || cursor === null) {
        return undefined;
    }
    const mcp = (cursor as { mcp?: unknown }).mcp;
    if (typeof mcp !== 'object' || mcp === null) {
        return undefined;
    }
    const registerServer = (mcp as { registerServer?: unknown }).registerServer;
    const unregisterServer = (mcp as { unregisterServer?: unknown }).unregisterServer;
    if (typeof registerServer !== 'function' || typeof unregisterServer !== 'function') {
        return undefined;
    }
    return mcp as CursorMcpApi;
}

export interface CursorMcpRegistrationOptions {
    projectRoot: string;
    launcherShimReady: Promise<string | undefined>;
    isCancelled: () => boolean;
    log: (message: string) => void;
    fileExists?: (filePath: string) => boolean;
}

export interface CursorMcpRegistrationHandle {
    readonly ready: Promise<boolean>;
    isRegistered(): boolean;
    dispose(): Promise<void>;
}

/** Tracks per-window ownership so dispose() only unregisters if this window registered. */
export function startCursorMcpRegistration(
    vscodeApi: unknown,
    options: CursorMcpRegistrationOptions
): CursorMcpRegistrationHandle {
    const cursorMcp = getCursorMcpApi(vscodeApi);
    if (!cursorMcp) {
        return {
            ready: Promise.resolve(false),
            isRegistered: () => false,
            dispose: async () => undefined
        };
    }

    const exists = options.fileExists ?? ((filePath: string) => fs.existsSync(filePath));
    let registered = false;
    let disposed = false;
    let disposePromise: Promise<void> | undefined;

    const safeUnregister = async (): Promise<void> => {
        if (!registered) {
            return;
        }
        registered = false;
        try {
            await Promise.resolve(cursorMcp.unregisterServer(CURSOR_MCP_SERVER_NAME));
            options.log(`[agent] unregistered Cursor MCP server (${CURSOR_MCP_SERVER_NAME})`);
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            options.log(`[agent] Cursor MCP unregister error: ${msg}`);
        }
    };

    const ready = (async (): Promise<boolean> => {
        let launcherPath: string | undefined;
        try {
            launcherPath = await options.launcherShimReady;
        } catch {
            launcherPath = undefined;
        }
        if (disposed || options.isCancelled()) {
            return false;
        }
        if (!launcherPath || !exists(launcherPath)) {
            options.log('[agent] skipping Cursor MCP registration: launcher shim unavailable');
            return false;
        }
        try {
            await Promise.resolve(
                cursorMcp.registerServer({
                    name: CURSOR_MCP_SERVER_NAME,
                    server: {
                        command: launcherPath,
                        args: ['mcp', '--workspace', options.projectRoot],
                        env: {}
                    }
                })
            );
        } catch (error: unknown) {
            if (!disposed && !options.isCancelled()) {
                const msg = error instanceof Error ? error.message : String(error);
                options.log(`[agent] Cursor MCP registration error: ${msg}`);
            }
            return false;
        }
        registered = true;
        if (disposed || options.isCancelled()) {
            await safeUnregister();
            return false;
        }
        options.log(`[agent] registered Cursor MCP server (${CURSOR_MCP_SERVER_NAME}) for ${options.projectRoot}`);
        return true;
    })();

    const dispose = (): Promise<void> => {
        disposed = true;
        disposePromise ??= (async (): Promise<void> => {
            await ready;
            await safeUnregister();
        })();
        return disposePromise;
    };

    return { ready, isRegistered: () => registered, dispose };
}
