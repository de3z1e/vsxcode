#!/usr/bin/env node
/**
 * Agent MCP protocol, workspace socket bridge, and headless 10-tool core check.
 * Runs in plain Node with ZERO vscode stub and isolates all 5 storage bases
 * (Sockets, Runs, DerivedData, Index, Format) into a temporary directory so
 * ~/Library/Developer/VSCode/ is never touched.
 *
 * Usage: npm run test:agent-mcp
 */
'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');

const REPO = path.resolve(__dirname, '..');
const OUT = path.join(REPO, 'out');
const FIXTURES = path.join(__dirname, 'fixtures');

// Loaded directly in plain Node with zero vscode stub.
const { workspaceKey } = require(path.join(OUT, 'utils', 'coreDataCodegen.js'));
const { buildCommandLine, buildInstallCommandLine, testCommandLine, testingViewCommandLine } = require(path.join(OUT, 'generators', 'buildTasks.js'));
const { resultStreamMeasured } = require(path.join(OUT, 'utils', 'xcodeToolchain.js'));
const { readLatestRunsIndex, readRunRecord } = require(path.join(OUT, 'utils', 'runRecords.js'));
const {
    AGENT_TOOL_NAMES,
    MCP_INSTRUCTIONS,
    MCP_TOOLS,
    formatMcpToolResult,
    toolError
} = require(path.join(OUT, 'agent', 'tools.js'));
const { startMcpStdioServer } = require(path.join(OUT, 'agent', 'mcpProtocol.js'));
const {
    MACOS_SUN_PATH_LIMIT,
    createRoutedToolBackend,
    createSocketToolClient,
    findLiveSocketForWorkspace,
    resolveHeadlessWorkspaceRoot,
    startWorkspaceSocketServer,
    sweepStaleSockets
} = require(path.join(OUT, 'agent', 'socketBridge.js'));
const {
    buildFrontendTypecheckArgs,
    createHeadlessBackend,
    hasBuiltSwiftModule,
    isImplicitModuleCacheWarm,
    newestProductMtimeMs,
    parseSwiftFrontendDiagnostics
} = require(path.join(OUT, 'agent', 'headlessCore.js'));
const {
    createUriSerializer,
    runLspDiagnostics
} = require(path.join(OUT, 'agent', 'lspDiagnostics.js'));
const {
    defaultFormatDir,
    materializedFormatConfigPath,
    resolveEffectiveFormatConfigPath,
    writeMaterializedFormatConfig
} = require(path.join(OUT, 'agent', 'formatConfig.js'));
const { createWindowToolBackend } = require(path.join(OUT, 'agent', 'windowBridge.js'));

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

function writeFile(filePath, contents) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents, 'utf8');
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function createPipeRpcClient() {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const pending = new Map();
    const unsolicited = [];
    let buf = '';

    serverToClient.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.length > 0) {
                const msg = JSON.parse(line);
                if (msg.id !== undefined && pending.has(msg.id)) {
                    const resolver = pending.get(msg.id);
                    pending.delete(msg.id);
                    resolver(msg);
                } else {
                    unsolicited.push(msg);
                }
            }
            nl = buf.indexOf('\n');
        }
    });

    return {
        input: clientToServer,
        output: serverToClient,
        unsolicited,
        sendRaw(text) {
            clientToServer.write(text);
        },
        notify(method, params) {
            clientToServer.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })}\n`);
        },
        request(id, method, params) {
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error(`Timeout waiting for MCP response id=${id} method=${method}`));
                }, 15_000);
                pending.set(id, (msg) => {
                    clearTimeout(timer);
                    resolve(msg);
                });
                clientToServer.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`);
            });
        },
        end() {
            clientToServer.end();
        }
    };
}

// ── 1. Stdio MCP Protocol ────────────────────────────────────────────────────

async function checkMcpProtocol() {
    console.log('MCP stdio protocol');
    let cancelSignalSeen = false;
    let eofSignalSeen = false;

    const mockBackend = {
        async callTool(name, args, signal) {
            if (name === 'status') {
                return { ok: true, mode: 'headless', workspacePath: '/tmp/ws', indexPath: '/tmp/idx', moduleCacheWarm: false, swiftFormatConfigPath: null, echo: args };
            }
            if (name === 'build') {
                return new Promise((resolve) => {
                    const onAbort = () => {
                        if (args.tag === 'cancel') { cancelSignalSeen = true; }
                        if (args.tag === 'eof') { eofSignalSeen = true; }
                        resolve({ ok: true, status: 'cancelled' });
                    };
                    if (signal?.aborted) { onAbort(); return; }
                    signal?.addEventListener('abort', onAbort, { once: true });
                });
            }
            return toolError('INTERNAL_ERROR', `unhandled mock tool ${name}`);
        },
        async syncProject() {
            return { ok: true, changed: false, swift: { added: 0, rehomed: 0, repointed: 0, caseFixed: 0, staleFound: 0, removed: 0 }, dataModels: { added: 0, updated: 0, removed: 0 }, changes: [] };
        }
    };

    const client = createPipeRpcClient();
    const server = startMcpStdioServer(mockBackend, {
        input: client.input,
        output: client.output,
        serverVersion: '4.2.0-test'
    });

    // initialize (2025-03-26 & 2024-11-05 & fallback)
    const init25 = await client.request(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    const init24 = await client.request(2, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    const initOther = await client.request(3, 'initialize', { protocolVersion: '2099-01-01', capabilities: {} });
    report(
        init25.result?.protocolVersion === '2025-03-26'
            && init24.result?.protocolVersion === '2024-11-05'
            && initOther.result?.protocolVersion === '2025-03-26'
            && init25.result?.serverInfo?.name === 'vsxcode'
            && init25.result?.instructions === MCP_INSTRUCTIONS
            && typeof init25.result?.capabilities?.tools === 'object',
        'initialize negotiates 2025-03-26 / 2024-11-05, returns capabilities and MCP instructions',
        `versions=[${init25.result?.protocolVersion},${init24.result?.protocolVersion},${initOther.result?.protocolVersion}]`
    );

    client.notify('notifications/initialized');
    client.notify('notifications/unknown_ignored');
    const pingRes = await client.request(4, 'ping');
    report(pingRes.result && Object.keys(pingRes.result).length === 0, 'ping returns empty result after notifications');

    // tools/list: exact 10 tools with strict schemas & annotations
    const listRes = await client.request(5, 'tools/list');
    const listedNames = (listRes.result?.tools || []).map((t) => t.name);
    const allAnnotated = (listRes.result?.tools || []).every(
        (t) => t.inputSchema?.type === 'object'
            && t.inputSchema?.additionalProperties === false
            && typeof t.annotations?.readOnlyHint === 'boolean'
            && typeof t.annotations?.destructiveHint === 'boolean'
            && typeof t.annotations?.idempotentHint === 'boolean'
            && typeof t.annotations?.openWorldHint === 'boolean'
    );
    report(
        listedNames.length === 10
            && AGENT_TOOL_NAMES.every((n, i) => listedNames[i] === n)
            && allAnnotated,
        'tools/list exposes exact 10 canonical tools with strict schemas and annotations',
        listedNames.join(', ')
    );

    // Malformed JSON (-32700), invalid envelope (-32600), unknown method (-32601), unknown tool (isError), invalid args
    const parseErrPromise = new Promise((resolve) => {
        const check = setInterval(() => {
            const found = client.unsolicited.find((m) => m.error?.code === -32700);
            if (found) { clearInterval(check); resolve(found); }
        }, 10);
    });
    client.sendRaw('{broken json\n');
    const parseErr = await parseErrPromise;
    report(parseErr.error?.code === -32700 && parseErr.id === null, 'malformed JSON returns -32700 Parse error without crashing loop');

    const invReqPromise = new Promise((resolve) => {
        const check = setInterval(() => {
            const found = client.unsolicited.find((m) => m.error?.code === -32600);
            if (found) { clearInterval(check); resolve(found); }
        }, 10);
    });
    client.sendRaw(`${JSON.stringify({ jsonrpc: '1.0', id: 'badver', method: 'ping' })}\n`);
    const invReq = await invReqPromise;
    report(invReq.error?.code === -32600, 'invalid JSON-RPC envelope returns -32600 Invalid Request');

    const unknownMethod = await client.request(6, 'resources/list');
    report(unknownMethod.error?.code === -32601, 'unknown method returns -32601 Method not found');

    const unknownTool = await client.request(7, 'tools/call', { name: 'does_not_exist', arguments: {} });
    const unknownPayload = JSON.parse(unknownTool.result.content[0].text);
    report(unknownTool.result?.isError === true && unknownPayload.code === 'UNKNOWN_TOOL', 'unknown tool returns MCP isError: true with UNKNOWN_TOOL');

    const badArgsTool = await client.request(8, 'tools/call', { name: 'status', arguments: ['not-an-object'] });
    const badArgsPayload = JSON.parse(badArgsTool.result.content[0].text);
    report(badArgsTool.result?.isError === true && badArgsPayload.code === 'INVALID_ARGUMENTS', 'non-object tool arguments return INVALID_ARGUMENTS');

    // notifications/cancelled aborts in-flight tool and suppresses stale response
    let staleCancelReply = false;
    client.sendRaw(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'build', arguments: { tag: 'cancel' } } })}\n`);
    await sleep(30);
    client.notify('notifications/cancelled', { requestId: 9 });
    await sleep(50);
    staleCancelReply = client.unsolicited.some((m) => m.id === 9);
    // Subsequent request still works cleanly
    const afterCancel = await client.request(10, 'tools/call', { name: 'status', arguments: {} });
    report(
        cancelSignalSeen && !staleCancelReply && afterCancel.result?.isError === false,
        'notifications/cancelled aborts in-flight tool call and suppresses stale response'
    );

    // Same-chunk tools/call + notifications/cancelled must NEVER invoke backend.callTool
    let sameChunkCalled = false;
    const sameChunkClient = createPipeRpcClient();
    const sameChunkServer = startMcpStdioServer(
        {
            callTool() { sameChunkCalled = true; return Promise.resolve({ ok: true }); },
            syncProject() { return Promise.resolve({ ok: true }); }
        },
        { input: sameChunkClient.input, output: sameChunkClient.output }
    );
    sameChunkClient.sendRaw(
        `${JSON.stringify({ jsonrpc: '2.0', id: 50, method: 'tools/call', params: { name: 'add_files', arguments: { paths: ['A.swift'] } } })}\n`
        + `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 50 } })}\n`
    );
    await sleep(30);
    sameChunkClient.end();
    await sameChunkServer.done;
    report(!sameChunkCalled, 'same-chunk tools/call + notifications/cancelled skips backend execution');

    // stdin EOF aborts active in-flight work cleanly and resolves server.done
    client.sendRaw(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'build', arguments: { tag: 'eof' } } })}\n`);
    await sleep(30);
    client.end();
    await server.done;
    report(eofSignalSeen, 'stdin EOF aborts active in-flight work and settles server.done');
}

// ── 2. Workspace Socket Bridge ───────────────────────────────────────────────

async function checkSocketBridge(tempRoot) {
    console.log('workspace socket bridge');
    const socketsDir = path.join(tempRoot, 'sockets');
    const sockTempDir = path.join(tempRoot, 'socktmp');
    fs.mkdirSync(socketsDir, { recursive: true });
    fs.mkdirSync(sockTempDir, { recursive: true });

    const worktreeA = path.join(tempRoot, 'wt-A');
    const worktreeB = path.join(tempRoot, 'wt-B');
    const nestedSubdirA = path.join(worktreeA, 'Sources', 'Feature');
    fs.mkdirSync(nestedSubdirA, { recursive: true });
    fs.mkdirSync(path.join(worktreeA, 'AppA.xcodeproj'), { recursive: true });
    fs.mkdirSync(worktreeB, { recursive: true });

    let serverACancelled = false;
    let serverADisconnectCancelled = false;

    const makeMockWindowBackend = (label) => ({
        async callTool(name, args, signal) {
            if (name === 'status') {
                return { ok: true, mode: 'window', workspacePath: label, indexPath: '/tmp', moduleCacheWarm: true, swiftFormatConfigPath: null };
            }
            if (name === 'build') {
                return new Promise((resolve) => {
                    const onAbort = () => {
                        if (args.kind === 'cancel') { serverACancelled = true; }
                        if (args.kind === 'disconnect') { serverADisconnectCancelled = true; }
                        resolve({ ok: true, status: 'cancelled' });
                    };
                    if (signal?.aborted) { onAbort(); return; }
                    signal?.addEventListener('abort', onAbort, { once: true });
                });
            }
            return toolError('INTERNAL_ERROR', `unexpected ${name}`);
        },
        async syncProject(params) {
            return {
                ok: true,
                projectFile: `${label}.xcodeproj`,
                changed: params.pruneMissing === true,
                swift: { added: 1, rehomed: 0, repointed: 0, caseFixed: 0, staleFound: 0, removed: 0 },
                dataModels: { added: 0, updated: 0, removed: 0 },
                changes: [`synced via ${label}`]
            };
        }
    });

    const srvA = await startWorkspaceSocketServer(worktreeA, makeMockWindowBackend('window-A'), { socketsDir, tempDir: sockTempDir });
    const srvB = await startWorkspaceSocketServer(worktreeB, makeMockWindowBackend('window-B'), { socketsDir, tempDir: sockTempDir });

    // Path length < 104 bytes & permissions (0700 dir, 0600 socket, 0600 discovery)
    const sockBytesA = Buffer.byteLength(srvA.socketPath, 'utf8');
    const dirMode = fs.statSync(path.dirname(srvA.socketPath)).mode & 0o777;
    const sockMode = fs.statSync(srvA.socketPath).mode & 0o777;
    const discMode = fs.statSync(srvA.discoveryPath).mode & 0o777;
    report(
        sockBytesA < MACOS_SUN_PATH_LIMIT && dirMode === 0o700 && sockMode === 0o600 && discMode === 0o600,
        'socket path < 104 bytes with 0700 dir, 0600 socket, and 0600 discovery permissions',
        `bytes=${sockBytesA} modes=${dirMode.toString(8)}/${sockMode.toString(8)}/${discMode.toString(8)}`
    );

    // 2-window worktree isolation + subdirectory cwd ancestor lookup + vsxcode/sync RPC
    let headlessFallbackCount = 0;
    const fakeHeadless = (root) => ({
        async callTool() {
            headlessFallbackCount += 1;
            return { ok: true, mode: 'headless', workspacePath: root, indexPath: '/tmp', moduleCacheWarm: false, swiftFormatConfigPath: null };
        },
        async syncProject() {
            headlessFallbackCount += 1;
            return { ok: true, projectFile: 'headless.xcodeproj', changed: false, swift: { added: 0, rehomed: 0, repointed: 0, caseFixed: 0, staleFound: 0, removed: 0 }, dataModels: { added: 0, updated: 0, removed: 0 }, changes: ['headless-sync'] };
        }
    });

    const routedA = createRoutedToolBackend(nestedSubdirA, fakeHeadless, { socketsDir, tempDir: sockTempDir });
    const routedB = createRoutedToolBackend(worktreeB, fakeHeadless, { socketsDir, tempDir: sockTempDir });
    const resA = await routedA.callTool('status', {});
    const resB = await routedB.callTool('status', {});
    const syncA = await routedA.syncProject({ pruneMissing: true });
    report(
        resA.mode === 'window' && resA.workspacePath === 'window-A'
            && resB.mode === 'window' && resB.workspacePath === 'window-B'
            && syncA.ok && syncA.projectFile === 'window-A.xcodeproj' && syncA.changed === true
            && headlessFallbackCount === 0,
        '2-window worktree isolation routes subdirectory cwd & vsxcode/sync strictly to owning window'
    );

    // $/cancelRequest over socket aborts server-side controller
    const cancelCtrl = new AbortController();
    const cancelPromise = routedA.callTool('build', { kind: 'cancel' }, cancelCtrl.signal);
    await sleep(40);
    cancelCtrl.abort();
    const cancelRes = await cancelPromise;
    await sleep(40);
    report(cancelRes.code === 'CANCELLED' && serverACancelled, '$/cancelRequest over socket aborts server-side AbortController');

    // Client socket raw disconnect aborts server-side controller
    await new Promise((resolve) => {
        const rawSock = net.createConnection(srvA.socketPath, () => {
            rawSock.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'build', arguments: { kind: 'disconnect' } } })}\n`);
            setTimeout(() => { rawSock.destroy(); resolve(); }, 40);
        });
    });
    await sleep(40);
    report(serverADisconnectCancelled, 'client socket disconnect aborts server-side in-flight AbortController');

    // dispose() awaits in-flight async cleanup before resolving and immediately removes discovery JSON
    let drainCleanupFinished = false;
    let drainAbortObserved = false;
    const drainWs = path.join(tempRoot, 'wt-drain');
    fs.mkdirSync(drainWs, { recursive: true });
    const drainSrv = await startWorkspaceSocketServer(
        drainWs,
        {
            async callTool(_name, _args, signal) {
                return new Promise((resolve) => {
                    signal?.addEventListener('abort', () => {
                        drainAbortObserved = true;
                        setTimeout(() => {
                            drainCleanupFinished = true;
                            resolve(toolError('CANCELLED', 'drained'));
                        }, 60);
                    }, { once: true });
                });
            },
            async syncProject() { return toolError('INTERNAL_ERROR', 'unused'); }
        },
        { socketsDir, tempDir: sockTempDir }
    );
    const drainClient = createSocketToolClient(drainSrv.socketPath);
    const drainReq = drainClient.callTool('build', {});
    await sleep(30);
    const drainDisposePromise = drainSrv.dispose();
    const drainClientRes = await drainReq;
    await drainDisposePromise;
    report(
        !drainClientRes.ok && drainClientRes.code === 'SOCKET_DISCONNECTED'
            && drainAbortObserved
            && drainCleanupFinished
            && !fs.existsSync(drainSrv.discoveryPath),
        'socketBridge.dispose() removes discovery JSON and awaits in-flight async handler cleanup before resolving',
        `aborted=${drainAbortObserved} cleaned=${drainCleanupFinished}`
    );

    // Mid-execution server disconnect returns SOCKET_DISCONNECTED WITHOUT falling back to headlessCore
    let dropFallbackCalled = false;
    const dropWs = path.join(tempRoot, 'wt-drop');
    fs.mkdirSync(dropWs, { recursive: true });
    const dropSrv = await startWorkspaceSocketServer(
        dropWs,
        {
            async callTool() {
                // Simulate window crash/dispose mid-execution
                setTimeout(() => { void dropSrv.dispose(); }, 30);
                return new Promise(() => { /* never resolves before drop */ });
            },
            async syncProject() { return toolError('INTERNAL_ERROR', 'unused'); }
        },
        { socketsDir, tempDir: sockTempDir }
    );
    const dropRouted = createRoutedToolBackend(
        dropWs,
        () => ({
            async callTool() { dropFallbackCalled = true; return { ok: true, mode: 'headless', workspacePath: dropWs, indexPath: '/tmp', moduleCacheWarm: false, swiftFormatConfigPath: null }; },
            async syncProject() { dropFallbackCalled = true; return toolError('INTERNAL_ERROR', 'fallback'); }
        }),
        { socketsDir, tempDir: sockTempDir }
    );
    const dropRes = await dropRouted.callTool('status', {});
    report(
        !dropRes.ok && dropRes.code === 'SOCKET_DISCONNECTED' && !dropFallbackCalled,
        'mid-execution server disconnect returns SOCKET_DISCONNECTED and does NOT invoke headless fallback',
        `${dropRes.code} fallback=${dropFallbackCalled}`
    );

    // Stale-PID sweep: removes dead-PID entries & dirs while positively sparing unrelated .json, unrelated temp dirs, and live PIDs
    const deadPid = 999_991;
    const deadSocketDir = path.join(sockTempDir, `vsxcode-mcp-${deadPid}-Ab12Cd`);
    const unrelatedTempDir = path.join(sockTempDir, 'keep-my-other-dir');
    const unrelatedJson = path.join(socketsDir, 'unrelated-config.json');
    const staleWs = path.join(tempRoot, 'wt-stale');
    fs.mkdirSync(deadSocketDir, { recursive: true });
    fs.mkdirSync(unrelatedTempDir, { recursive: true });
    fs.mkdirSync(staleWs, { recursive: true });
    writeFile(unrelatedJson, JSON.stringify({ hello: 'keep me' }));
    const staleDiscPath = path.join(socketsDir, `${workspaceKey(staleWs)}.json`);
    writeFile(staleDiscPath, JSON.stringify({
        schemaVersion: 1,
        workspacePath: staleWs,
        pid: deadPid,
        socketPath: path.join(deadSocketDir, 'mcp.sock'),
        extensionVersion: '4.2.0',
        startedAt: new Date().toISOString()
    }));

    const swept = sweepStaleSockets({
        socketsDir,
        tempDir: sockTempDir,
        isRunning: (pid) => pid !== deadPid
    });
    report(
        !fs.existsSync(staleDiscPath)
            && !fs.existsSync(deadSocketDir)
            && fs.existsSync(unrelatedJson)
            && fs.existsSync(unrelatedTempDir)
            && fs.existsSync(srvA.discoveryPath)
            && fs.existsSync(srvB.discoveryPath)
            && swept.removedDiscoveries.includes(staleDiscPath),
        'stale-PID sweep removes dead entries while sparing live PIDs, unrelated .json, and unrelated temp dirs'
    );

    // dispose() spares a discovery file replaced by a newer PID
    const newerRecord = {
        schemaVersion: 1,
        workspacePath: srvB.workspacePath,
        pid: process.pid + 12345,
        socketPath: '/tmp/other-window/mcp.sock',
        extensionVersion: '4.2.0',
        startedAt: new Date().toISOString()
    };
    writeFile(srvB.discoveryPath, JSON.stringify(newerRecord));
    await srvB.dispose();
    const stillThere = JSON.parse(fs.readFileSync(srvB.discoveryPath, 'utf8'));
    report(
        stillThere.pid === newerRecord.pid && !fs.existsSync(srvB.socketPath),
        'dispose() removes own socket dir while sparing a discovery file replaced by a newer PID'
    );
    fs.unlinkSync(srvB.discoveryPath);

    // Dispose srvA and prove subdirectory cwd resolves ancestor .xcodeproj root in headless fallback
    await srvA.dispose();
    const noLive = findLiveSocketForWorkspace(nestedSubdirA, { socketsDir, tempDir: sockTempDir });
    const fallbackRes = await routedA.callTool('status', {});
    const fallbackSync = await routedA.syncProject({});
    report(
        noLive === undefined
            && resolveHeadlessWorkspaceRoot(nestedSubdirA) === fs.realpathSync(worktreeA)
            && fallbackRes.mode === 'headless'
            && fallbackRes.workspacePath === fs.realpathSync(worktreeA)
            && fallbackSync.changes[0] === 'headless-sync',
        'after window dispose, subdirectory cwd cleanly falls back to ancestor .xcodeproj root in headless mode'
    );
}

// ── 3. Pure Command-Line & Frontend-Arg Unit Checks ──────────────────────────

function checkCommandLinesAndArgs(tempRoot) {
    console.log('command-line & frontend-arg helpers');
    const simConfig = {
        projectFile: 'App.xcodeproj',
        schemeName: 'App',
        targetName: 'App',
        productName: 'App',
        simulatorDevice: 'iPhone 17 Pro',
        simulatorUdid: '11111111-2222-3333-4444-555555555555',
        destinationType: 'simulator',
        buildConfiguration: 'Debug'
    };
    const macConfig = {
        ...simConfig,
        simulatorDevice: 'My Mac',
        simulatorUdid: '',
        destinationType: 'mac'
    };
    const guiToolchain = {
        developerDir: '/Applications/Xcode.app/Contents/Developer',
        version: { major: 27, minor: 2, patch: 0, build: '27B52' },
        simulatorUI: { kind: 'deviceHub', appPath: '/Applications/Xcode.app/Contents/Developer/Applications/DeviceHub.app' }
    };
    const headlessToolchain = { ...guiToolchain, simulatorUI: null };
    const customDD = '/tmp/isolated-dd/App';

    const withGuiCmd = testingViewCommandLine(simConfig, '/tmp/ws', { action: 'test', include: ['AppTests'], exclude: [], derivedDataPath: customDD }, guiToolchain);
    const headlessCmd = testingViewCommandLine(simConfig, '/tmp/ws', { action: 'test', include: ['AppTests'], exclude: [], derivedDataPath: customDD }, headlessToolchain);
    report(
        withGuiCmd.includes('open -a')
            && !headlessCmd.includes('open -a')
            && !headlessCmd.includes('open ')
            && headlessCmd.includes(`-derivedDataPath '${customDD}'`)
            && resultStreamMeasured(headlessToolchain) === true,
        'simulatorUI: null suppresses DeviceHub/Simulator open in testingViewCommandLine while keeping resultStreamMeasured true'
    );

    const macBuildCmd = buildCommandLine(macConfig, '/tmp/ws', { derivedDataPath: customDD });
    const simInstallCmd = buildInstallCommandLine(simConfig, '/tmp/ws', headlessToolchain, { derivedDataPath: customDD });
    const simTestCmd = testCommandLine(simConfig, '/tmp/ws', headlessToolchain, { derivedDataPath: customDD });
    report(
        macBuildCmd.includes(`-derivedDataPath '${customDD}'`)
            && macBuildCmd.includes(`touch -c '${customDD}/Build/Products/Debug/App.app'`)
            && simInstallCmd.includes(`-derivedDataPath '${customDD}'`)
            && simInstallCmd.includes(`'${customDD}/Build/Products/Debug-iphonesimulator/App.app'`)
            && simTestCmd.includes(`-derivedDataPath '${customDD}'`),
        'custom derivedDataPath overrides -derivedDataPath and app paths across build, buildInstall, and test command lines'
    );

    // Frontend args: unwrap -Xfrontend and replace primary file in-place without duplicating
    const feArgs = buildFrontendTypecheckArgs(
        ['-module-name', 'App', '/tmp/ws/A.swift', '/tmp/ws/B.swift', '-Xfrontend', '-warn-long-function-bodies=100', '-DDEBUG'],
        '/tmp/ws/A.swift'
    );
    const primaryOccurrences = feArgs.filter((a) => a === '/tmp/ws/A.swift').length;
    report(
        feArgs[0] === '-frontend' && feArgs[1] === '-typecheck'
            && !feArgs.includes('-Xfrontend')
            && feArgs.includes('-warn-long-function-bodies=100')
            && feArgs[feArgs.indexOf('-primary-file') + 1] === '/tmp/ws/A.swift'
            && primaryOccurrences === 1,
        'buildFrontendTypecheckArgs unwraps -Xfrontend and replaces primary file in-place without duplication'
    );

    // Column-less diagnostics (<unknown>:0: error: ...) are captured as globalWarnings
    const parsedUnknown = parseSwiftFrontendDiagnostics(
        "<unknown>:0: error: unknown argument: '-bogus-flag'\n",
        '/tmp/ws',
        '/tmp/ws/A.swift'
    );
    report(
        parsedUnknown.globalWarnings.some((w) => w.includes("unknown argument: '-bogus-flag'")),
        'parseSwiftFrontendDiagnostics captures column-less <unknown>:0 errors'
    );

    // Case-mismatched and intra-workspace-symlinked paths on darwin in buildFrontendTypecheckArgs & parseSwiftFrontendDiagnostics
    const caseWs = path.join(tempRoot, 'CaseSymWs');
    const realSwift = path.join(caseWs, 'Sources', 'Alpha.swift');
    const linkSwift = path.join(caseWs, 'Sources', 'AlphaLink.swift');
    writeFile(realSwift, 'struct Alpha {}\n');
    fs.symlinkSync('Alpha.swift', linkSwift);
    const linkFeArgs = buildFrontendTypecheckArgs(
        ['-module-name', 'App', linkSwift, '-DDEBUG'],
        realSwift
    );
    const caseFeArgs = buildFrontendTypecheckArgs(
        ['-module-name', 'App', path.join(caseWs, 'sources', 'alpha.swift'), '-DDEBUG'],
        realSwift
    );
    const parsedSymDiag = parseSwiftFrontendDiagnostics(
        `${linkSwift}:3:5: error: type mismatch\n${path.join(caseWs, 'sources', 'alpha.swift')}:1:1: note: declared here\n`,
        caseWs,
        realSwift
    );
    report(
        linkFeArgs.filter((a) => a === '-primary-file').length === 1
            && !linkFeArgs.includes(realSwift)
            && caseFeArgs.filter((a) => a === '-primary-file').length === 1
            && parsedSymDiag.diagnostics.length === 1
            && parsedSymDiag.diagnostics[0].notes.length === 1
            && parsedSymDiag.diagnostics[0].notes[0].file === 'Sources/Alpha.swift',
        'buildFrontendTypecheckArgs and parseSwiftFrontendDiagnostics normalize darwin casing and intra-workspace symlinks',
        `noteFile=${parsedSymDiag.diagnostics[0]?.notes[0]?.file}`
    );

    // Nested framework .swiftmodule detection & freshness (including macOS symlinked Modules -> Versions/A/Modules and depth-4 PackageFrameworks)
    const olderProducts = path.join(tempRoot, 'prod-old', 'Debug');
    const newerProducts = path.join(tempRoot, 'prod-new', 'Debug');
    const oldMod = path.join(olderProducts, 'VSXcodeCheckKit.framework', 'Modules', 'VSXcodeCheckKit.swiftmodule', 'arm64-apple-macos.swiftmodule');
    writeFile(oldMod, 'old');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(oldMod, past, past);

    // Real macOS framework bundle layout with Modules symlink -> Versions/A/Modules + depth-4 PackageFrameworks module
    const versionedMod = path.join(newerProducts, 'VSXcodeCheckKit.framework', 'Versions', 'A', 'Modules', 'VSXcodeCheckKit.swiftmodule', 'arm64-apple-macos.swiftmodule');
    writeFile(versionedMod, 'new-symlinked');
    fs.symlinkSync('Versions/A/Modules', path.join(newerProducts, 'VSXcodeCheckKit.framework', 'Modules'));
    const pkgFwMod = path.join(newerProducts, 'PackageFrameworks', 'PkgLib.framework', 'Modules', 'PkgLib.swiftmodule', 'arm64-apple-macos.swiftmodule');
    writeFile(pkgFwMod, 'new-pkg-fw');
    report(
        hasBuiltSwiftModule(newerProducts, 'VSXcodeCheckKit')
            && hasBuiltSwiftModule(newerProducts, 'PkgLib')
            && !hasBuiltSwiftModule(newerProducts, 'MissingModule')
            && newestProductMtimeMs(newerProducts) > newestProductMtimeMs(olderProducts),
        'hasBuiltSwiftModule and newestProductMtimeMs follow macOS framework Modules symlinks and depth-4 PackageFrameworks'
    );
}

// ── 4. Real End-to-End Headless Backend ──────────────────────────────────────

function setupMacFixture(wsDir) {
    const bundle = path.join(wsDir, 'VSXcodeCheck.xcodeproj');
    fs.mkdirSync(bundle, { recursive: true });
    const waitMarker = path.join(wsDir, '.wait-marker');
    const waitAfterMarker = path.join(wsDir, '.wait-after-marker');
    const xcproj = fs.readFileSync(path.join(FIXTURES, 'background-build', 'VSXcodeCheck.xcproj.txt'), 'utf8')
        .replace('__WAIT_MARKER__', waitMarker)
        .replace('__WAIT_AFTER_MARKER__', waitAfterMarker);
    fs.writeFileSync(path.join(bundle, 'project.xcproj'), xcproj, 'utf8');

    const sources = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'background-build', 'sources.json'), 'utf8')).files;
    for (const [rel, text] of Object.entries(sources)) {
        writeFile(path.join(wsDir, rel), text);
    }
    // Add a second test method (testFailToggle) so we can verify targeted passing & failing test runs cleanly
    writeFile(
        path.join(wsDir, 'Tests', 'KitTests.swift'),
        [
            'import XCTest',
            'import VSXcodeCheckKit',
            'import VSXcodeCheckTestSupport',
            '',
            'final class KitTests: XCTestCase {',
            '    func testShout() {',
            '        XCTAssertEqual(KitThing(name: TestWords.name).shout(), TestWords.shouted)',
            '    }',
            '    func testFailureCase() {',
            '        XCTAssertEqual("actual", "expected")',
            '    }',
            '}',
            ''
        ].join('\n')
    );
    return { bundle, waitMarker };
}

async function checkHeadlessEndToEnd(tempRoot) {
    console.log('headless 10-tool core (real xcodebuild + swiftc -frontend, all 5 roots isolated)');
    const ws = path.join(tempRoot, 'headless-ws');
    const runsBaseDir = path.join(tempRoot, 'isolated-runs');
    const derivedDataBaseDir = path.join(tempRoot, 'isolated-dd');
    const indexBaseDir = path.join(tempRoot, 'isolated-index');
    const formatBaseDir = path.join(tempRoot, 'isolated-format');
    const { waitMarker } = setupMacFixture(ws);

    // Pre-materialize a format config under isolated formatBaseDir so status surfaces it
    const materializedFmt = path.join(formatBaseDir, `${workspaceKey(fs.realpathSync(ws))}.json`);
    writeFile(materializedFmt, JSON.stringify({ version: 1, indentation: { spaces: 4 } }));

    const backend = createHeadlessBackend(ws, {
        runsBaseDir,
        derivedDataBaseDir,
        indexBaseDir,
        formatBaseDir
    });

    // status, project, which_targets, add_files, set_build_setting (sensitive refused even with allowSensitive: true), select, validate
    const status = await backend.callTool('status', {});
    report(
        status.ok && status.mode === 'headless'
            && status.projectFile === 'VSXcodeCheck.xcodeproj'
            && status.format === 'xcproj'
            && status.scheme === 'VSXcodeCheckMain'
            && status.moduleCacheWarm === false
            && status.swiftFormatConfigPath === materializedFmt,
        'headless status reports project, scheme, cold module cache, and materialized swiftFormatConfigPath',
        `scheme=${status.scheme} swift=${status.swiftVersion} xcode=${status.xcodeVersion}`
    );

    const proj = await backend.callTool('project', { target: 'VSXcodeCheckMain' });
    report(proj.ok && proj.targets.length === 5 && proj.testTargets.includes('VSXcodeCheckTests'), 'headless project inspects all 5 targets and testTargets');

    const wt = await backend.callTool('which_targets', { paths: ['Kit/Kit.swift', 'Main/UsesKit.swift'] });
    report(
        wt.ok && wt.entries[0]?.targets.includes('VSXcodeCheckKit') && wt.entries[1]?.targets.includes('VSXcodeCheckMain'),
        'headless which_targets maps synchronized folder files accurately'
    );

    const addSync = await backend.callTool('add_files', { paths: ['Main/UsesKit.swift'] });
    report(addSync.ok && !addSync.changed && addSync.changes[0]?.action === 'synchronized-folder', 'headless add_files respects synchronized folders');

    const sens = await backend.callTool('set_build_setting', {
        target: 'VSXcodeCheckMain',
        key: 'DEVELOPMENT_TEAM',
        value: 'TEAM999999',
        allowSensitive: true
    });
    const sensMcp = formatMcpToolResult(sens);
    report(
        !sens.ok && sens.code === 'SENSITIVE_SETTING_REQUIRES_CONFIRMATION' && sensMcp.isError === true,
        'headless set_build_setting ignores allowSensitive: true and refuses DEVELOPMENT_TEAM (MCP isError: true)'
    );

    const sel = await backend.callTool('select', { scheme: 'VSXcodeCheckMain' });
    report(!sel.ok && sel.code === 'HEADLESS_UNSUPPORTED' && formatMcpToolResult(sel).isError === true, 'headless select returns HEADLESS_UNSUPPORTED');

    const val = await backend.callTool('validate', {});
    report(val.ok && val.parsed && val.lintOk, 'headless validate passes project.xcproj');

    // diagnostics validation & cold-cache immediate guard (< 500 ms)
    const emptyDiag = await backend.callTool('diagnostics', { files: [] });
    const missingDiag = await backend.callTool('diagnostics', { files: ['Main/NoSuchFile.swift'] });
    const escapeDiag = await backend.callTool('diagnostics', { files: ['../outside.swift'] });
    const tCold0 = Date.now();
    const coldDiag = await backend.callTool('diagnostics', { files: ['Kit/Kit.swift'], destination: 'mac' });
    const coldMs = Date.now() - tCold0;
    report(
        !emptyDiag.ok && emptyDiag.code === 'INVALID_ARGUMENTS'
            && !missingDiag.ok && missingDiag.code === 'FILE_NOT_FOUND'
            && !escapeDiag.ok && escapeDiag.code === 'WORKSPACE_ESCAPE'
            && coldDiag.ok && coldDiag.cacheState === 'cold' && coldMs < 500,
        'headless diagnostics validates args/escape/missing and guards cold cache immediately',
        `cold=${coldMs}ms`
    );

    // Real headless macOS build (passing) + verify Runs/ record & isolated DerivedData
    const passBuild = await backend.callTool('build', { scheme: 'VSXcodeCheckMain', destination: 'mac' });
    const buildRecord = passBuild.ok ? await readRunRecord(passBuild.recordPath) : undefined;
    const latestAfterBuild = await readLatestRunsIndex(ws, runsBaseDir);
    report(
        passBuild.ok && passBuild.status === 'passed' && passBuild.errorCount === 0
            && formatMcpToolResult(passBuild).isError === false
            && buildRecord?.kind === 'build' && buildRecord?.status === 'passed'
            && latestAfterBuild?.byKind.build?.id === buildRecord?.id
            && fs.existsSync(path.join(derivedDataBaseDir, workspaceKey(fs.realpathSync(ws)), 'workspace.json')),
        'real headless build passes on macOS, writes 4.1.0 BuildRunRecord + isolated DerivedData workspace.json',
        `${passBuild.durationMs}ms`
    );

    // Real headless build({ forTesting: true }) -> Debug configuration
    const bft = await backend.callTool('build', { scheme: 'VSXcodeCheckMain', destination: 'mac', forTesting: true });
    report(
        bft.ok && bft.status === 'passed' && bft.action === 'build-for-testing' && bft.configuration === 'Debug',
        'real headless build({ forTesting: true }) passes in Debug configuration',
        `${bft.durationMs}ms`
    );

    // Real headless build failure -> ok: true, status: 'failed', MCP isError: false, structured errors[]
    const usesKitPath = path.join(ws, 'Main', 'UsesKit.swift');
    const origUsesKit = fs.readFileSync(usesKitPath, 'utf8');
    fs.writeFileSync(usesKitPath, origUsesKit.replace('-> String {', '-> String {\n        let broken: Int = "nope"\n'), 'utf8');
    const failBuild = await backend.callTool('build', { scheme: 'VSXcodeCheckMain', destination: 'mac' });
    const failBuildMcp = formatMcpToolResult(failBuild);
    fs.writeFileSync(usesKitPath, origUsesKit, 'utf8');
    report(
        failBuild.ok && failBuild.status === 'failed'
            && failBuildMcp.isError === false
            && failBuild.errorCount >= 1 && failBuild.errors.length >= 1,
        'failing headless build returns { ok: true, status: "failed" } with MCP isError: false and structured errors[]',
        `errors=${failBuild.errorCount}`
    );

    // Real headless build cancellation using Kit's __WAIT_MARKER__
    writeFile(waitMarker, 'hold');
    const kitPath = path.join(ws, 'Kit', 'Kit.swift');
    const origKit = fs.readFileSync(kitPath, 'utf8');
    fs.writeFileSync(kitPath, `${origKit}\n// cancel trigger\n`, 'utf8');
    const cancelBuildCtrl = new AbortController();
    const cancelBuildPromise = backend.callTool('build', { scheme: 'VSXcodeCheckMain', destination: 'mac' }, cancelBuildCtrl.signal);
    await sleep(1500);
    cancelBuildCtrl.abort();
    const cancelBuild = await cancelBuildPromise;
    try { fs.unlinkSync(waitMarker); } catch { /* ignore */ }
    fs.writeFileSync(kitPath, origKit, 'utf8');
    const cancelRecord = cancelBuild.ok ? await readRunRecord(cancelBuild.recordPath) : undefined;
    report(
        cancelBuild.ok && cancelBuild.status === 'cancelled' && cancelRecord?.status === 'cancelled',
        'cancelled headless build kills detached xcodebuild process group and records status: "cancelled" in Runs/'
    );

    // Rebuild once cleanly so VSXcodeCheckKit.framework & VSXcodeCheckPackage are up to date for warm diagnostics
    await backend.callTool('build', { scheme: 'VSXcodeCheckMain', destination: 'mac' });

    // Create an older dummy editorProductsRoot so we prove newer DerivedData productsRoot wins
    const staleEditorMod = path.join(
        indexBaseDir,
        workspaceKey(fs.realpathSync(ws)),
        'DerivedData', 'Build', 'Products', 'Debug',
        'VSXcodeCheckKit.framework', 'Modules', 'VSXcodeCheckKit.swiftmodule', 'arm64-apple-macos.swiftmodule'
    );
    writeFile(staleEditorMod, 'stale-corrupt-module');
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(staleEditorMod, oldTime, oldTime);
    fs.utimesSync(path.dirname(staleEditorMod), oldTime, oldTime);
    fs.utimesSync(path.join(indexBaseDir, workspaceKey(fs.realpathSync(ws)), 'DerivedData', 'Build', 'Products', 'Debug', 'VSXcodeCheckKit.framework'), oldTime, oldTime);

    // One-time warm via allowColdCache: true on Kit/Kit.swift -> cacheState: 'warmed', workspace.json written, staleDependents populated
    const warmOnce = await backend.callTool('diagnostics', { files: ['Kit/Kit.swift'], destination: 'mac', allowColdCache: true });
    const indexMarkerExists = fs.existsSync(path.join(indexBaseDir, workspaceKey(fs.realpathSync(ws)), 'workspace.json'));
    const warmCacheNow = isImplicitModuleCacheWarm(path.join(indexBaseDir, workspaceKey(fs.realpathSync(ws)), 'ModuleCache'));
    const staleNames = warmOnce.ok ? warmOnce.staleDependents.map((s) => s.target) : [];
    report(
        warmOnce.ok && warmOnce.cacheState === 'warmed'
            && indexMarkerExists && warmCacheNow
            && staleNames.includes('VSXcodeCheckMain')
            && staleNames.includes('VSXcodeCheckTests'),
        'diagnostics({ allowColdCache: true }) warms Index/<key>/ModuleCache, writes workspace.json, and reports staleDependents',
        `stale=[${staleNames.join(',')}]`
    );

    // Subsequent warm diagnostics WITHOUT allowColdCache: real type error + unmatched file + zero false framework warning
    fs.writeFileSync(usesKitPath, origUsesKit.replace('-> String {', '-> String {\n        let mismatch: Int = "wrong"\n'), 'utf8');
    const orphanPath = path.join(ws, 'Orphan.swift');
    writeFile(orphanPath, 'struct Orphan {}\n');
    const tWarm0 = Date.now();
    const warmDiag = await backend.callTool('diagnostics', { files: ['Main/UsesKit.swift', 'Orphan.swift'], destination: 'mac' });
    const warmMs = Date.now() - tWarm0;
    fs.writeFileSync(usesKitPath, origUsesKit, 'utf8');
    fs.unlinkSync(orphanPath);

    const mainReport = warmDiag.ok ? warmDiag.files.find((f) => f.path === 'Main/UsesKit.swift') : undefined;
    const orphanReport = warmDiag.ok ? warmDiag.files.find((f) => f.path === 'Orphan.swift') : undefined;
    const hasFalseKitWarning = warmDiag.ok && warmDiag.warnings.some((w) => w.includes('VSXcodeCheckKit'));
    const typeErr = mainReport?.diagnostics.find((d) => d.severity === 'error' && d.message.includes('cannot convert'));
    report(
        warmDiag.ok && warmDiag.cacheState === 'warm'
            && warmMs < 1500
            && typeErr !== undefined && typeErr.line === 6 && typeErr.column > 0
            && !hasFalseKitWarning
            && warmDiag.warnings.length === 0
            && orphanReport?.target === null && typeof orphanReport?.warning === 'string',
        'subsequent warm diagnostics runs fast without allowColdCache, catches 1-based type error, avoids false framework warnings, and handles unmatched files',
        `warm=${warmMs}ms line=${typeErr?.line}:${typeErr?.column} warnings=${warmDiag.warnings?.length}`
    );

    // Intra-workspace symlink + case-mismatched path in warm headless diagnostics + AbortSignal on diagnostics & validate
    const linkUsesKit = path.join(ws, 'Main', 'LinkUsesKit.swift');
    fs.symlinkSync('UsesKit.swift', linkUsesKit);
    const symCaseDiag = await backend.callTool('diagnostics', {
        files: ['Main/LinkUsesKit.swift', 'main/useskit.swift'],
        destination: 'mac'
    });
    fs.unlinkSync(linkUsesKit);
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const abortedDiag = await backend.callTool('diagnostics', { files: ['Main/UsesKit.swift'], destination: 'mac' }, abortedCtrl.signal);
    const abortedVal = await backend.callTool('validate', { checkXcodebuild: true }, abortedCtrl.signal);
    // Mid-flight AbortSignal against a real running xcrun swiftc child process group (fresh cold cache takes ~10-14s without abort)
    const coldAbortBackend = createHeadlessBackend(ws, {
        runsBaseDir,
        derivedDataBaseDir,
        indexBaseDir: path.join(tempRoot, 'index-cold-abort'),
        formatBaseDir
    });
    const midDiagCtrl = new AbortController();
    const tMid0 = Date.now();
    const midDiagPromise = coldAbortBackend.callTool(
        'diagnostics',
        { files: ['Kit/Kit.swift'], destination: 'mac', allowColdCache: true },
        midDiagCtrl.signal
    );
    setTimeout(() => midDiagCtrl.abort(), 80);
    const midDiagRes = await midDiagPromise;
    const midDiagMs = Date.now() - tMid0;
    report(
        symCaseDiag.ok
            && symCaseDiag.files.length === 2
            && symCaseDiag.files.every((f) => f.target === 'VSXcodeCheckMain')
            && !abortedDiag.ok && abortedDiag.code === 'CANCELLED'
            && !midDiagRes.ok && midDiagRes.code === 'CANCELLED' && midDiagMs < 5000
            && !abortedVal.ok && abortedVal.code === 'CANCELLED',
        'headless diagnostics matches darwin case-mismatched & symlinked files to owning target and honors pre-aborted & mid-flight AbortSignal alongside validate',
        `targets=[${symCaseDiag.ok ? symCaseDiag.files.map((f) => f.target).join(',') : symCaseDiag.code}] midDiag=${midDiagMs}ms`
    );

    // test({ action: 'list' }) via scanTestSources
    const listed = await backend.callTool('test', { action: 'list', destination: 'mac' });
    const kitTargetNode = listed.ok ? listed.targets.find((t) => t.id === 'VSXcodeCheckTests') : undefined;
    const kitClassNode = kitTargetNode?.children.find((c) => c.label === 'KitTests');
    report(
        listed.ok && listed.source === 'scan'
            && kitClassNode?.children.some((m) => m.id === 'VSXcodeCheckTests/KitTests/testShout')
            && kitClassNode?.children.some((m) => m.id === 'VSXcodeCheckTests/KitTests/testFailureCase')
            && listed.warnings.length > 0,
        'headless test({ action: "list" }) discovers XCTestCase methods via scanTestSources under Tests/',
        JSON.stringify(listed.counts)
    );

    // Passing targeted test run
    const passTest = await backend.callTool('test', {
        action: 'run',
        scheme: 'VSXcodeCheckMain',
        destination: 'mac',
        tests: ['VSXcodeCheckTests/KitTests/testShout']
    });
    const passTestRecord = passTest.ok ? await readRunRecord(passTest.recordPath) : undefined;
    report(
        passTest.ok && passTest.status === 'passed'
            && passTest.passed === 1 && passTest.failed === 0
            && passTestRecord?.kind === 'test' && passTestRecord?.test.passed === 1,
        'headless targeted passing test records deduplicated passed=1 in 4.1.0 TestRunRecord',
        `passed=${passTest.passed} failed=${passTest.failed} ${passTest.durationMs}ms`
    );

    // Failing assertion test run -> ok: true, status: 'failed', MCP isError: false, 1-based failure line
    const failTest = await backend.callTool('test', {
        action: 'run',
        scheme: 'VSXcodeCheckMain',
        destination: 'mac',
        tests: ['VSXcodeCheckTests/KitTests/testFailureCase']
    });
    const failTestMcp = formatMcpToolResult(failTest);
    const firstMsg = failTest.ok ? failTest.failures[0]?.messages[0] : undefined;
    report(
        failTest.ok && failTest.status === 'failed'
            && failTestMcp.isError === false
            && failTest.failed === 1
            && firstMsg !== undefined && firstMsg.line === 10,
        'headless failing assertion test returns { ok: true, status: "failed" } (MCP isError: false) with 1-based failure location',
        `failed=${failTest.failed} line=${firstMsg?.line} msg=${firstMsg?.text}`
    );

    // Test compile failure -> buildErrors populated
    const kitTestPath = path.join(ws, 'Tests', 'KitTests.swift');
    const origKitTest = fs.readFileSync(kitTestPath, 'utf8');
    fs.writeFileSync(kitTestPath, origKitTest.replace('TestWords.shouted', 'UndefinedTestSymbol'), 'utf8');
    const compileFailTest = await backend.callTool('test', {
        action: 'run',
        scheme: 'VSXcodeCheckMain',
        destination: 'mac',
        tests: ['VSXcodeCheckTests/KitTests/testShout']
    });
    fs.writeFileSync(kitTestPath, origKitTest, 'utf8');
    report(
        compileFailTest.ok && compileFailTest.status === 'failed'
            && Array.isArray(compileFailTest.buildErrors) && compileFailTest.buildErrors.length >= 1,
        'headless test compile error returns status: "failed" with buildErrors[] populated',
        `buildErrors=${compileFailTest.buildErrors?.length ?? 0}`
    );

    // Strict argument type validation on test (never silently drops bad types into running full suite)
    const badTestsArg = await backend.callTool('test', { tests: 'VSXcodeCheckTests/KitTests/testShout' });
    const badActionArg = await backend.callTool('test', { action: 123 });
    const badExcludeArg = await backend.callTool('test', { exclude: 'VSXcodeCheckTests' });
    report(
        !badTestsArg.ok && badTestsArg.code === 'INVALID_ARGUMENTS'
            && !badActionArg.ok && badActionArg.code === 'INVALID_ARGUMENTS'
            && !badExcludeArg.ok && badExcludeArg.code === 'INVALID_ARGUMENTS',
        'headless test rejects non-array tests/exclude and non-string action with INVALID_ARGUMENTS'
    );

    // Nested projectFile (Sub/VSXcodeCheck.xcodeproj) resolves buildGraph projectDir to Sub/
    const nestedWs = path.join(tempRoot, 'nested-ws');
    const nestedSub = path.join(nestedWs, 'Sub');
    setupMacFixture(nestedSub);
    const nestedBackend = createHeadlessBackend(nestedWs, {
        runsBaseDir,
        derivedDataBaseDir,
        indexBaseDir,
        formatBaseDir
    });
    const nestedList = await nestedBackend.callTool('test', {
        action: 'list',
        projectFile: 'Sub/VSXcodeCheck.xcodeproj',
        destination: 'mac'
    });
    const nestedProjectFileDirect = await nestedBackend.callTool('status', {
        projectFile: 'Sub/VSXcodeCheck.xcodeproj/project.xcproj'
    });
    report(
        nestedList.ok && nestedList.counts.tests === 2
            && nestedProjectFileDirect.ok && nestedProjectFileDirect.projectFile === 'Sub/VSXcodeCheck.xcodeproj',
        'nested projectFile (Sub/VSXcodeCheck.xcodeproj & .../project.xcproj) resolves buildGraph projectDir cleanly',
        `nestedTests=${nestedList.counts?.tests}`
    );

    // Pre-aborted build & test return CANCELLED without writing phantom Runs/ records; escaping status returns WORKSPACE_ESCAPE
    const latestBeforeAbort = await readLatestRunsIndex(ws, runsBaseDir);
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedBuild = await backend.callTool('build', { scheme: 'VSXcodeCheckMain', destination: 'mac' }, preAborted.signal);
    const abortedTest = await backend.callTool('test', { action: 'run', scheme: 'VSXcodeCheckMain', destination: 'mac' }, preAborted.signal);
    const latestAfterAbort = await readLatestRunsIndex(ws, runsBaseDir);
    const statusEscape = await backend.callTool('status', { projectFile: '../escape.xcodeproj' });
    report(
        !abortedBuild.ok && abortedBuild.code === 'CANCELLED'
            && !abortedTest.ok && abortedTest.code === 'CANCELLED'
            && latestBeforeAbort?.latest?.id === latestAfterAbort?.latest?.id
            && !statusEscape.ok && statusEscape.code === 'WORKSPACE_ESCAPE',
        'pre-aborted build/test write no phantom Runs/ record and status rejects escaping projectFile with WORKSPACE_ESCAPE'
    );
}

// ── 5. Pure-Node window helpers: lspDiagnostics, formatConfig, windowBridge ──

async function checkWindowBridgeHelpers(tempRoot) {
    console.log('\n── Window Bridge Pure-Node Modules (lspDiagnostics, formatConfig, windowBridge) ──');

    const realWs = path.join(tempRoot, 'lsp-ws-real');
    const symWs = path.join(tempRoot, 'lsp-ws-link [a]{b}*c');
    writeFile(path.join(realWs, 'Kit', 'Model.swift'), 'public struct Model { public init() {} }\n');
    writeFile(path.join(realWs, 'Main', 'App.swift'), 'let x: Int = "bad"\n');
    writeFile(path.join(realWs, 'Main', 'Clean.swift'), 'struct Clean {}\n');
    writeFile(path.join(realWs, 'Unmatched.swift'), 'struct Unmatched {}\n');
    fs.symlinkSync(realWs, symWs);

    const openDocs = [
        {
            fsPath: path.join(symWs, 'Kit', 'Model.swift'),
            uri: `file://${encodeURI(path.join(symWs, 'Kit', 'Model.swift'))}`,
            isDirty: true
        }
    ];
    const keeper = new Map([
        [path.join(realWs, 'Kit', 'Model.swift').toLowerCase(), 'Kit'],
        [path.join(realWs, 'Main', 'App.swift').toLowerCase(), 'Main'],
        [path.join(realWs, 'Main', 'Clean.swift').toLowerCase(), 'Main']
    ]);
    const deps = new Map([
        ['Kit', []],
        ['Mid', ['Kit']],
        ['App', ['Mid']]
    ]);

    const events = [];
    let serving = true;
    let simulateCrash = false;
    let openDuringPull = false;
    const serialize = createUriSerializer();

    const adapter = {
        isServing: () => serving,
        openDocuments: () => openDocs,
        filePathToUri: (fsPath) => `file://${encodeURI(fsPath)}`,
        keeperOf: () => keeper,
        graphDependencies: () => deps,
        didOpen: async (uri) => { events.push(`open:${path.basename(uri)}`); },
        didClose: async (uri) => { events.push(`close:${path.basename(uri)}`); },
        pullDiagnostics: async (uri) => {
            events.push(`pull-start:${path.basename(uri)}`);
            await new Promise((resolve) => setTimeout(resolve, 25));
            if (simulateCrash) {
                serving = false;
                throw new Error('server crashed');
            }
            if (openDuringPull && uri.endsWith('App.swift')) {
                openDocs.push({
                    fsPath: path.join(symWs, 'Main', 'App.swift'),
                    uri,
                    isDirty: false
                });
            }
            events.push(`pull-end:${path.basename(uri)}`);
            if (uri.endsWith('App.swift')) {
                return {
                    kind: 'full',
                    items: [{
                        range: { start: { line: 0, character: 13 } },
                        severity: 1,
                        message: "cannot convert value of type 'String' to specified type 'Int'",
                        relatedInformation: [{
                            location: {
                                uri: `file://${encodeURI(path.join(realWs, 'Kit', 'Model.swift'))}`,
                                range: { start: { line: 0, character: 0 } }
                            },
                            message: 'declared here'
                        }]
                    }]
                };
            }
            if (uri.endsWith('Clean.swift')) {
                return { kind: 'unchanged', resultId: 'r1' };
            }
            return { kind: 'full', items: [] };
        }
    };

    const diagRes = await runLspDiagnostics(
        symWs,
        ['Kit/Model.swift', 'Main/App.swift', 'Main/Clean.swift', 'Unmatched.swift'],
        adapter,
        serialize
    );
    const modelRep = diagRes?.ok ? diagRes.files.find((f) => f.path === 'Kit/Model.swift') : undefined;
    const appRep = diagRes?.ok ? diagRes.files.find((f) => f.path === 'Main/App.swift') : undefined;
    const cleanRep = diagRes?.ok ? diagRes.files.find((f) => f.path === 'Main/Clean.swift') : undefined;
    const unmatchedRep = diagRes?.ok ? diagRes.files.find((f) => f.path === 'Unmatched.swift') : undefined;
    const staleTargets = diagRes?.ok ? diagRes.staleDependents.map((s) => `${s.target}->${s.dependsOn}`) : [];

    report(
        diagRes?.ok === true && diagRes.engine === 'sourcekit-lsp'
            && modelRep?.target === 'Kit' && modelRep?.unsavedBuffer === true
            && !events.includes('open:Model.swift') && !events.includes('close:Model.swift')
            && appRep?.target === 'Main' && appRep?.unsavedBuffer === false
            && appRep?.diagnostics[0]?.line === 1 && appRep?.diagnostics[0]?.column === 14
            && appRep?.diagnostics[0]?.notes[0]?.file === 'Kit/Model.swift' && appRep?.diagnostics[0]?.notes[0]?.line === 1
            && cleanRep?.diagnostics.length === 0
            && unmatchedRep?.target === null && typeof unmatchedRep?.warning === 'string'
            && !events.includes('open:Unmatched.swift')
            && staleTargets.includes('Mid->Kit') && staleTargets.includes('App->Kit'),
        'lspDiagnostics handles symlinked open dirty tabs, full/unchanged reports, relatedInformation notes, unmatched files, and transitive staleDependents',
        `events=[${events.join(',')}] stale=[${staleTargets.join(',')}]`
    );

    // Concurrent transient pulls serialize per URI (no interleaved open/open/close/close)
    events.length = 0;
    await Promise.all([
        runLspDiagnostics(symWs, ['Main/App.swift'], adapter, serialize),
        runLspDiagnostics(symWs, ['Main/App.swift'], adapter, serialize)
    ]);
    const serializedOrder = events.join(',');
    report(
        serializedOrder === 'open:App.swift,pull-start:App.swift,pull-end:App.swift,close:App.swift,open:App.swift,pull-start:App.swift,pull-end:App.swift,close:App.swift',
        'lspDiagnostics serializes concurrent transient didOpen/pull/didClose calls per URI',
        serializedOrder
    );

    // Mid-pull opened tab skips didClose
    events.length = 0;
    openDuringPull = true;
    await runLspDiagnostics(symWs, ['Main/App.swift'], adapter, serialize);
    openDuringPull = false;
    openDocs.splice(1); // restore openDocs
    report(
        events.includes('open:App.swift') && !events.includes('close:App.swift'),
        'lspDiagnostics skips didClose when user opens the file mid-pull',
        events.join(',')
    );

    // Server crash mid-pull returns undefined for clean fallback
    simulateCrash = true;
    const crashedRes = await runLspDiagnostics(symWs, ['Main/App.swift'], adapter, serialize);
    simulateCrash = false;
    serving = true;
    report(
        crashedRes === undefined,
        'lspDiagnostics returns undefined when SourceKit-LSP crashes mid-pull'
    );

    // Boundary & existence errors
    const escRes = await runLspDiagnostics(symWs, ['../outside.swift'], adapter, serialize);
    const missRes = await runLspDiagnostics(symWs, ['Main/Missing.swift'], adapter, serialize);
    report(
        escRes?.ok === false && escRes.code === 'WORKSPACE_ESCAPE'
            && missRes?.ok === false && missRes.code === 'FILE_NOT_FOUND',
        'lspDiagnostics rejects escaping and missing files with WORKSPACE_ESCAPE / FILE_NOT_FOUND'
    );

    // 5b. formatConfig: atomic 0600/0700 write, idempotent rewrite skip, VSXCODE_FORMAT_DIR & fallback
    const fmtDir = path.join(tempRoot, 'format-config-dir');
    const prevFmtEnv = process.env.VSXCODE_FORMAT_DIR;
    process.env.VSXCODE_FORMAT_DIR = fmtDir;
    try {
        const expectedPath = materializedFormatConfigPath(symWs);
        const writtenPath = await writeMaterializedFormatConfig(symWs, JSON.stringify({ version: 1, lineLength: 100 }, null, 2));
        const dirMode = fs.statSync(fmtDir).mode & 0o777;
        const fileMode = fs.statSync(writtenPath).mode & 0o777;
        const mtime1 = fs.statSync(writtenPath).mtimeMs;
        await new Promise((resolve) => setTimeout(resolve, 25));
        await writeMaterializedFormatConfig(symWs, JSON.stringify({ version: 1, lineLength: 100 }, null, 2));
        const mtime2 = fs.statSync(writtenPath).mtimeMs;
        const resolvedMat = resolveEffectiveFormatConfigPath(symWs);

        const localOnlyWs = path.join(tempRoot, 'fmt-local-only');
        writeFile(path.join(localOnlyWs, '.vscode', '.swift-format'), '{"version":1}\n');
        const resolvedLocal = resolveEffectiveFormatConfigPath(localOnlyWs);

        report(
            defaultFormatDir() === fmtDir
                && writtenPath === expectedPath
                && dirMode === 0o700 && fileMode === 0o600
                && mtime1 === mtime2
                && resolvedMat === writtenPath
                && resolvedLocal === path.join(fs.realpathSync(localOnlyWs), '.vscode', '.swift-format'),
            'formatConfig writes atomically with 0700/0600 perms, skips identical rewrites, respects VSXCODE_FORMAT_DIR, and falls back to .vscode/.swift-format',
            `dirMode=${dirMode.toString(8)} fileMode=${fileMode.toString(8)}`
        );
    } finally {
        if (prevFmtEnv === undefined) { delete process.env.VSXCODE_FORMAT_DIR; } else { process.env.VSXCODE_FORMAT_DIR = prevFmtEnv; }
    }

    // 5c. windowBridge over real Unix socket: trust gates, sensitive modal, select, status, package fallback, dispose
    const wbWs = path.join(tempRoot, 'wb-ws');
    setupMacFixture(wbWs);
    const wbSocketsDir = path.join(tempRoot, 'wb-sockets');
    const wbStorage = {
        runsBaseDir: path.join(tempRoot, 'wb-runs'),
        derivedDataBaseDir: path.join(tempRoot, 'wb-dd'),
        indexBaseDir: path.join(tempRoot, 'wb-index'),
        formatBaseDir: path.join(tempRoot, 'wb-format')
    };
    const wbFmtPath = await writeMaterializedFormatConfig(wbWs, '{"version":1,"lineLength":120}\n', wbStorage.formatBaseDir);

    let trusted = false;
    let lspServing = true;
    let activeConfig = undefined; // start undefined to verify seeding via select + fallback handling!
    let modalAnswer = false;
    const modalCalls = [];
    const appliedSelections = [];
    let projectMutatedCount = 0;
    let buildCalls = 0;
    let testListCalls = 0;
    let testRunCalls = 0;

    const wbBackend = createWindowToolBackend({
        workspacePath: wbWs,
        isTrusted: () => trusted,
        getBuildConfig: () => activeConfig,
        getLanguageStatus: () => (lspServing ? {
            serving: true,
            targetCount: 3,
            swiftVersion: '6.4.2',
            moduleCachePath: path.join(wbStorage.indexBaseDir, 'mc'),
            productsRoot: path.join(wbStorage.indexBaseDir, 'products')
        } : undefined),
        runLspDiagnostics: async (files) => ({
            ok: true,
            engine: 'sourcekit-lsp',
            files: files.map((f) => ({ path: f, target: 'VSXcodeCheckMain', unsavedBuffer: false, diagnostics: [] })),
            staleDependents: [],
            warnings: []
        }),
        getFormatInfo: () => ({
            enabled: true,
            binaryPath: '/usr/bin/swift-format',
            configPath: wbFmtPath,
            profileMode: 'global'
        }),
        runBuild: async (req) => {
            buildCalls += 1;
            return {
                ok: true,
                status: 'passed',
                action: req.forTesting ? 'build-for-testing' : 'build',
                scheme: req.config.schemeName,
                target: req.config.targetName,
                configuration: req.config.buildConfiguration || 'Debug',
                destination: { type: req.config.destinationType || 'mac', name: req.config.simulatorDevice },
                durationMs: 12,
                exitCode: 0,
                errorCount: 0,
                warningCount: 0,
                errors: [],
                warnings: [],
                recordPath: '/tmp/r.json',
                logPath: '/tmp/r.log'
            };
        },
        listTests: async () => {
            testListCalls += 1;
            return { ok: true, source: 'sourcekit-lsp', targets: [], counts: { targets: 0, classes: 0, tests: 0 }, warnings: [] };
        },
        runTests: async () => {
            testRunCalls += 1;
            return {
                ok: true,
                status: 'passed',
                passed: 1,
                failed: 0,
                skipped: 0,
                failures: [],
                tests: [{ id: 'VSXcodeCheckTests/KitTests/testShout', status: 'passed' }],
                durationMs: 15,
                exitCode: 0,
                recordPath: '/tmp/t.json',
                logPath: '/tmp/t.log'
            };
        },
        confirmSensitiveSetting: async (details) => {
            modalCalls.push(details);
            return modalAnswer;
        },
        applySelection: async (nextConfig, changed) => {
            // Brief async yield exercises real selectChain serialization under concurrent select() calls.
            await new Promise((r) => setTimeout(r, 15));
            activeConfig = nextConfig;
            appliedSelections.push({ nextConfig, changed });
        },
        onProjectMutated: () => { projectMutatedCount += 1; },
        storageOverrides: wbStorage
    });

    const wbServer = await startWorkspaceSocketServer(wbWs, wbBackend, {
        socketsDir: wbSocketsDir,
        extensionVersion: '4.2.0-test'
    });
    const wbClient = createRoutedToolBackend(wbWs, () => createHeadlessBackend(wbWs, wbStorage), { socketsDir: wbSocketsDir });

    // Untrusted workspace: mutating/executing tools refused, read-only & live LSP diagnostics allowed!
    const untrustedBuild = await wbClient.callTool('build', { destination: 'mac' });
    const untrustedTestRun = await wbClient.callTool('test', { action: 'run', destination: 'mac' });
    const untrustedSelect = await wbClient.callTool('select', { destination: 'mac' });
    const untrustedAdd = await wbClient.callTool('add_files', { paths: ['Main/UsesKit.swift'] });
    const untrustedSet = await wbClient.callTool('set_build_setting', { key: 'SWIFT_VERSION', value: '6.0' });
    const untrustedSync = await wbClient.syncProject({});
    const untrustedValXb = await wbClient.callTool('validate', { checkXcodebuild: true });
    // Headless diagnostics fallback is also refused when untrusted!
    lspServing = false;
    const untrustedDiagFallback = await wbClient.callTool('diagnostics', { files: ['Main/UsesKit.swift'], destination: 'mac' });
    lspServing = true;

    const untrustedStatus = await wbClient.callTool('status', {});
    const untrustedProject = await wbClient.callTool('project', {});
    const untrustedWhich = await wbClient.callTool('which_targets', { paths: ['Main/UsesKit.swift'] });
    const untrustedValOffline = await wbClient.callTool('validate', {});
    const untrustedTestList = await wbClient.callTool('test', { action: 'list' });
    const untrustedLiveDiag = await wbClient.callTool('diagnostics', { files: ['Main/UsesKit.swift'] });

    report(
        untrustedBuild.code === 'WORKSPACE_UNTRUSTED'
            && untrustedTestRun.code === 'WORKSPACE_UNTRUSTED'
            && untrustedSelect.code === 'WORKSPACE_UNTRUSTED'
            && untrustedAdd.code === 'WORKSPACE_UNTRUSTED'
            && untrustedSet.code === 'WORKSPACE_UNTRUSTED'
            && untrustedSync.code === 'WORKSPACE_UNTRUSTED'
            && untrustedValXb.code === 'WORKSPACE_UNTRUSTED'
            && untrustedDiagFallback.code === 'WORKSPACE_UNTRUSTED'
            && buildCalls === 0 && testRunCalls === 0
            && untrustedStatus.ok && untrustedStatus.mode === 'window' && untrustedStatus.swiftFormatConfigPath === wbFmtPath
            && untrustedProject.ok
            && untrustedWhich.ok
            && untrustedValOffline.ok
            && untrustedTestList.ok && untrustedTestList.source === 'scan'
            && untrustedLiveDiag.ok && untrustedLiveDiag.engine === 'sourcekit-lsp',
        'windowBridge enforces WORKSPACE_UNTRUSTED on all executing/mutating ops (including validate checkXcodebuild & headless diagnostics fallback) while allowing read-only tools & live LSP',
        `status=${untrustedStatus.mode} list=${untrustedTestList.source}`
    );

    // Trust workspace and test select (seeding from undefined + destination reset), sensitive setting modal, and diagnostics fallback
    trusted = true;
    const seededSelect = await wbClient.callTool('select', { scheme: 'VSXcodeCheckMain', configuration: 'Release', destination: 'mac' });
    report(
        seededSelect.ok && seededSelect.scheme === 'VSXcodeCheckMain'
            && seededSelect.configuration === 'Release'
            && seededSelect.destination.type === 'mac'
            && appliedSelections.length === 1 && appliedSelections[0].changed.seeded === true
            && activeConfig.isPhysicalDevice === undefined && activeConfig.deviceIdentifier === undefined,
        'windowBridge select seeds undefined buildTaskConfig cleanly and updates live state',
        JSON.stringify(seededSelect)
    );

    // Live test list now delegates to host.listTests() because activeConfig exists for same project
    const liveTestList = await wbClient.callTool('test', { action: 'list' });
    const liveBuild = await wbClient.callTool('build', {});
    const liveTestRun = await wbClient.callTool('test', { action: 'run' });
    report(
        liveTestList.ok && testListCalls === 1
            && liveBuild.ok && buildCalls === 1
            && liveTestRun.ok && testRunCalls === 1,
        'windowBridge routes live test(list/run) and build to WindowBridgeHost when activeConfig matches'
    );

    // Sensitive build setting: invalid key / escaping projectFile fail BEFORE modal; allowSensitive ignored; decline vs allow
    const badKeySet = await wbClient.callTool('set_build_setting', { key: 'DEVELOPMENT_TEAM[sdk=iphoneos*]', value: 'X' });
    const escProjSet = await wbClient.callTool('set_build_setting', { key: 'DEVELOPMENT_TEAM', value: 'X', projectFile: '../escape.xcodeproj' });
    const modalCountBeforeDecline = modalCalls.length;
    modalAnswer = false;
    const declinedSet = await wbClient.callTool('set_build_setting', {
        key: 'DEVELOPMENT_TEAM',
        value: 'TEAM999',
        target: 'VSXcodeCheckMain',
        allowSensitive: true
    });
    const pbxAfterDecline = fs.readFileSync(path.join(wbWs, 'VSXcodeCheck.xcodeproj', 'project.xcproj'), 'utf8');
    modalAnswer = true;
    const approvedSet = await wbClient.callTool('set_build_setting', {
        key: 'DEVELOPMENT_TEAM',
        value: 'TEAM999',
        target: 'VSXcodeCheckMain'
    });
    const pbxAfterApprove = fs.readFileSync(path.join(wbWs, 'VSXcodeCheck.xcodeproj', 'project.xcproj'), 'utf8');
    report(
        badKeySet.code === 'INVALID_SETTING_KEY'
            && escProjSet.code === 'WORKSPACE_ESCAPE'
            && modalCountBeforeDecline === 0
            && declinedSet.code === 'USER_DECLINED'
            && !pbxAfterDecline.includes('TEAM999')
            && approvedSet.ok && approvedSet.changed === true
            && pbxAfterApprove.includes('TEAM999')
            && projectMutatedCount === 1,
        'windowBridge validates key/boundary before modal, ignores agent allowSensitive, blocks on decline, and applies + refreshes on approval',
        `modals=${modalCalls.length} mutated=${projectMutatedCount}`
    );

    // Package-mode diagnostics fallback forwards activeConfig (with symbolic DestinationType, NOT stale device/sim UDID)
    // even in multi-project workspaces, and does NOT leak activeConfig's destination/scheme when targeting a different projectFile.
    const secondBundle = path.join(wbWs, 'Second.xcodeproj');
    fs.mkdirSync(secondBundle, { recursive: true });
    fs.copyFileSync(
        path.join(wbWs, 'VSXcodeCheck.xcodeproj', 'project.xcproj'),
        path.join(secondBundle, 'project.xcproj')
    );
    lspServing = false;
    const savedActiveConfig = activeConfig;
    activeConfig = {
        ...savedActiveConfig,
        destinationType: 'device',
        isPhysicalDevice: true,
        simulatorDevice: 'Unplugged iPhone',
        simulatorUdid: '00000000-DEAD-BEEF-0000-000000000000',
        deviceIdentifier: 'UNPLUGGED-DEVICE-ID'
    };
    const pkgFallbackStaleDeviceDiag = await wbClient.callTool('diagnostics', { files: ['Main/UsesKit.swift'] });
    const siblingProjectDiag = await wbClient.callTool('diagnostics', {
        files: ['Main/UsesKit.swift'],
        projectFile: 'Second.xcodeproj'
    });
    activeConfig = savedActiveConfig;
    fs.rmSync(secondBundle, { recursive: true, force: true });
    report(
        pkgFallbackStaleDeviceDiag.ok && pkgFallbackStaleDeviceDiag.engine === 'swiftc-frontend'
            && pkgFallbackStaleDeviceDiag.cacheState === 'cold'
            && pkgFallbackStaleDeviceDiag.warnings.some((w) => w.includes('not currently serving'))
            && siblingProjectDiag.ok && siblingProjectDiag.engine === 'swiftc-frontend'
            && siblingProjectDiag.warnings.some((w) => w.includes('differed from active VS Code selection')),
        'windowBridge diagnostics fallback forwards symbolic DestinationType (immune to unplugged device IDs) and avoids leaking active destination into sibling projects',
        pkgFallbackStaleDeviceDiag.warnings?.[0]
    );

    // Parallel select calls mutating distinct fields (configuration + scheme) serialize so neither overwrites the other
    const [selA, selB] = await Promise.all([
        wbClient.callTool('select', { configuration: 'Debug' }),
        wbClient.callTool('select', { scheme: 'VSXcodeCheckKit' })
    ]);
    report(
        selA.ok && selB.ok
            && activeConfig.buildConfiguration === 'Debug'
            && activeConfig.schemeName === 'VSXcodeCheckKit',
        'windowBridge serializes concurrent select calls mutating distinct fields without lost updates',
        `config=${activeConfig.buildConfiguration} scheme=${activeConfig.schemeName}`
    );

    // Explicit configuration override differing from active selection ('Debug') also falls back to headlessCore
    lspServing = true;
    const overrideFallbackDiag = await wbClient.callTool('diagnostics', {
        files: ['Main/UsesKit.swift'],
        configuration: 'Release',
        destination: 'mac'
    });
    report(
        overrideFallbackDiag.ok && overrideFallbackDiag.engine === 'swiftc-frontend'
            && overrideFallbackDiag.warnings.some((w) => w.includes('differed from active VS Code selection')),
        'windowBridge diagnostics falls back to headlessCore when explicit configuration override differs from active selection'
    );

    // Dispose cleans up socket discovery JSON
    const discoveryExistsBefore = fs.existsSync(wbServer.discoveryPath);
    await wbServer.dispose();
    const discoveryExistsAfter = fs.existsSync(wbServer.discoveryPath);
    report(
        discoveryExistsBefore && !discoveryExistsAfter,
        'windowBridge server.dispose() removes discovery JSON cleanly'
    );
}

async function main() {
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-agent-mcp-')));
    try {
        await checkMcpProtocol();
        await checkSocketBridge(tempRoot);
        checkCommandLinesAndArgs(tempRoot);
        await checkHeadlessEndToEnd(tempRoot);
        await checkWindowBridgeHelpers(tempRoot);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
    if (failures > 0) {
        console.error(`\n${failures} check(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll agent MCP checks passed.');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
