// Zero-dependency MCP server speaking newline-delimited JSON-RPC 2.0 over stdio (zero vscode imports).
import { StringDecoder } from 'string_decoder';
import type { Readable, Writable } from 'stream';
import {
    formatMcpToolResult,
    isAgentToolName,
    MCP_INSTRUCTIONS,
    MCP_TOOLS,
    toolError
} from './tools';
import type { AgentToolBackend } from './tools';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26';

const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;

type JsonRpcId = string | number | null;

interface InFlightRequest {
    controller: AbortController;
    cancelled: boolean;
    promise: Promise<void>;
}

export interface McpStdioServerOptions {
    input?: Readable;
    output?: Writable;
    serverName?: string;
    serverVersion?: string;
}

export interface McpStdioServerHandle {
    /** Resolves once the input stream closes and every in-flight tool request has settled. */
    readonly done: Promise<void>;
    /** Aborts all active tool calls and detaches listeners from the input stream. */
    close(): Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
    return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function requestKey(id: string | number): string {
    return `${typeof id}:${String(id)}`;
}

export function startMcpStdioServer(
    backend: AgentToolBackend,
    options: McpStdioServerOptions = {}
): McpStdioServerHandle {
    const input = options.input ?? process.stdin;
    const output = options.output ?? process.stdout;
    const serverName = options.serverName ?? 'vsxcode';
    const serverVersion = options.serverVersion ?? '4.2.0';

    const decoder = new StringDecoder('utf8');
    const inFlight = new Map<string, InFlightRequest>();
    let buffer = '';
    let closed = false;
    let outputClosed = false;

    const writeMessage = (payload: Record<string, unknown>): void => {
        if (outputClosed || output.destroyed || output.writableEnded) {
            return;
        }
        try {
            output.write(`${JSON.stringify(payload)}\n`);
        } catch {
            outputClosed = true;
        }
    };

    const sendResult = (id: JsonRpcId, result: unknown): void => {
        writeMessage({ jsonrpc: '2.0', id, result });
    };

    const sendError = (id: JsonRpcId, code: number, message: string): void => {
        writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
    };

    const handleToolCall = (id: JsonRpcId, params: unknown): void => {
        if (!isPlainObject(params) || typeof params.name !== 'string') {
            sendResult(id, formatMcpToolResult(toolError('INVALID_ARGUMENTS', 'tools/call requires a string "name"')));
            return;
        }
        const toolName = params.name;
        if (!isAgentToolName(toolName)) {
            sendResult(id, formatMcpToolResult(toolError('UNKNOWN_TOOL', `Unknown VSXcode tool "${toolName}"`)));
            return;
        }
        if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
            sendResult(id, formatMcpToolResult(toolError('INVALID_ARGUMENTS', `Tool "${toolName}" arguments must be a JSON object`)));
            return;
        }
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const controller = new AbortController();
        const key = id !== null ? requestKey(id) : `null:${Date.now()}:${Math.random()}`;
        const entry: InFlightRequest = {
            controller,
            cancelled: false,
            promise: Promise.resolve()
        };
        inFlight.set(key, entry);

        const run = (async () => {
            try {
                await Promise.resolve();
                if (entry.cancelled || closed) {
                    return;
                }
                const result = await backend.callTool(toolName, args, controller.signal);
                if (!entry.cancelled && !closed) {
                    sendResult(id, formatMcpToolResult(result));
                }
            } catch (error) {
                if (!entry.cancelled && !closed) {
                    const message = error instanceof Error ? error.message : String(error);
                    sendResult(id, formatMcpToolResult(toolError('INTERNAL_ERROR', message)));
                }
            } finally {
                if (inFlight.get(key) === entry) {
                    inFlight.delete(key);
                }
            }
        })();
        entry.promise = run;
    };

    const handleLine = (rawLine: string): void => {
        const line = rawLine.trim();
        if (line.length === 0) {
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            sendError(null, JSONRPC_PARSE_ERROR, 'Parse error');
            return;
        }

        if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
            const id = isPlainObject(parsed) && isValidId(parsed.id) ? parsed.id : null;
            sendError(id, JSONRPC_INVALID_REQUEST, 'Invalid Request');
            return;
        }

        const hasId = Object.prototype.hasOwnProperty.call(parsed, 'id');
        if (hasId && !isValidId(parsed.id)) {
            sendError(null, JSONRPC_INVALID_REQUEST, 'Invalid Request: id must be string, number, or null');
            return;
        }
        const id: JsonRpcId | undefined = hasId ? (parsed.id as JsonRpcId) : undefined;
        const { method, params } = parsed;

        if (id === undefined) {
            if (method === 'notifications/cancelled' && isPlainObject(params)) {
                const targetId = params.requestId;
                if (typeof targetId === 'string' || (typeof targetId === 'number' && Number.isFinite(targetId))) {
                    const entry = inFlight.get(requestKey(targetId));
                    if (entry) {
                        entry.cancelled = true;
                        entry.controller.abort();
                    }
                }
            }
            // notifications/initialized and unknown notifications require no reply per JSON-RPC 2.0.
            return;
        }

        switch (method) {
            case 'initialize': {
                const requested = isPlainObject(params) && typeof params.protocolVersion === 'string'
                    ? params.protocolVersion
                    : undefined;
                const negotiated = requested !== undefined
                    && (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
                    ? requested
                    : DEFAULT_MCP_PROTOCOL_VERSION;
                sendResult(id, {
                    protocolVersion: negotiated,
                    capabilities: { tools: {} },
                    serverInfo: { name: serverName, version: serverVersion },
                    instructions: MCP_INSTRUCTIONS
                });
                return;
            }
            case 'ping':
                sendResult(id, {});
                return;
            case 'tools/list':
                sendResult(id, { tools: MCP_TOOLS });
                return;
            case 'tools/call':
                handleToolCall(id, params);
                return;
            default:
                sendError(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
                return;
        }
    };

    const onData = (chunk: Buffer | string): void => {
        if (closed) { return; }
        buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
            const line = buffer.slice(0, newline).replace(/\r$/, '');
            buffer = buffer.slice(newline + 1);
            handleLine(line);
            newline = buffer.indexOf('\n');
        }
    };

    const onOutputError = (): void => {
        outputClosed = true;
    };

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });

    const shutdown = async (): Promise<void> => {
        if (closed) {
            await done;
            return;
        }
        closed = true;
        input.off('data', onData);
        input.off('end', onInputEnd);
        input.off('close', onInputClose);
        input.off('error', onInputError);
        decoder.end();
        buffer = '';
        const pending: Promise<void>[] = [];
        for (const entry of inFlight.values()) {
            entry.cancelled = true;
            entry.controller.abort();
            pending.push(entry.promise);
        }
        await Promise.allSettled(pending);
        output.off('error', onOutputError);
        resolveDone();
    };

    const onInputEnd = (): void => {
        // Per MCP stdio spec, EOF signals client disconnect, so abort active work cleanly.
        void shutdown();
    };

    const onInputClose = (): void => {
        void shutdown();
    };

    const onInputError = (): void => {
        void shutdown();
    };

    output.on('error', onOutputError);
    input.on('data', onData);
    input.on('end', onInputEnd);
    input.on('close', onInputClose);
    input.on('error', onInputError);

    return {
        done,
        close: shutdown
    };
}
