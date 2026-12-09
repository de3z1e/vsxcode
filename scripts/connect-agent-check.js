#!/usr/bin/env node
/**
 * Connect Agent, Copilot MCP provider, and Cursor MCP auto-registration check.
 *
 * Covers:
 * - package.json manifest (mcpServerDefinitionProviders, zero languageModelTools,
 *   vsxcode.connectAgent on navigation@6 + commandPalette gate, copyAgentPrompt on 1_agent@2)
 * - src/agent/connectAgentCommands.ts (shell quoting, expanded ~/.cursor/mcp.json JSON,
 *   ~/.claude/settings.json PostToolUse hook JSON + live /bin/sh exit-code mapping 0->0, 1->2, 2->0,
 *   buildCheckCliCommand, findAgentCliBinary env-override & discovery, parseXcodeMcpStatus)
 * - src/agent/cursorMcp.ts (register/unregister lifecycle, non-Xcode no-unregister,
 *   failed-shim guard, catch-all function-Proxy rejection, mid-startup deactivate races)
 * - compiled out/extension.js activation in isolated child processes (empty/non-Xcode zero
 *   xcode-select/xcodebuild spawns, [] -> .xcodeproj creation event + definition,
 *   context.extensionUri fallback, non-Xcode deactivate never calling unregisterServer)
 * - src/agent/connectAgent.ts (one-click cwd: projectRoot, failed-shim refusal, untrusted
 *   workspace, missing binary, already-exists handling, missing/existing ~/.cursor/mcp.json,
 *   early QuickPick hide aborting xcrun probe without mutating disposed QuickPick, zero repo files)
 *
 * Usage: npm run test:connect-agent
 */
'use strict';

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'out');

const {
    buildCheckCliCommand,
    buildClaudeCodeSetup,
    buildClaudeHookCommand,
    buildClaudeHookSnippet,
    buildCodexSetup,
    buildCursorMcpJsonSnippet,
    findAgentCliBinary,
    parseXcodeMcpStatus
} = require(path.join(OUT, 'agent', 'connectAgentCommands.js'));
const {
    CURSOR_MCP_SERVER_NAME,
    getCursorMcpApi,
    startCursorMcpRegistration
} = require(path.join(OUT, 'agent', 'cursorMcp.js'));

let failures = 0;
function report(ok, label, detail) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined ? `  (${detail})` : ''}`);
    if (!ok) { failures += 1; }
}

function listTree(dir) {
    const out = [];
    const walk = (cur) => {
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
            const full = path.join(cur, entry.name);
            const rel = path.relative(dir, full);
            out.push(rel);
            if (entry.isDirectory()) {
                walk(full);
            }
        }
    };
    if (fs.existsSync(dir)) { walk(dir); }
    return out.sort();
}

// ── Child-process runner for compiled out/extension.js activation scenarios ──

if (process.argv[2] === '--child-extension') {
    const payload = JSON.parse(process.argv[3]);
    runExtensionChild(payload).then(
        (result) => {
            process.stdout.write(JSON.stringify(result));
            process.exit(0);
        },
        (error) => {
            process.stderr.write(String(error && error.stack ? error.stack : error));
            process.exit(1);
        }
    );
} else {
    main().catch((error) => {
        console.error(error && error.stack ? error.stack : error);
        process.exit(1);
    });
}

async function runExtensionChild(cfg) {
    const Module = require('module');
    const spawnedBinaries = [];

    const recordSpawn = (cmd) => {
        const base = path.basename(String(cmd || ''));
        spawnedBinaries.push(base);
    };

    const origExecFile = cp.execFile;
    const origExecFileSync = cp.execFileSync;
    const origSpawn = cp.spawn;
    const origSpawnSync = cp.spawnSync;
    cp.execFile = function (file, args, opts, cb) {
        recordSpawn(file);
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        if (typeof args === 'function') { cb = args; args = []; opts = {}; }
        const base = path.basename(String(file || ''));
        if (base === 'xcode-select' || base === 'xcodebuild' || base === 'xcrun') {
            if (cb) {
                setImmediate(() => cb(new Error(`blocked in test: ${base}`), '', ''));
            }
            return { kill() {} };
        }
        return origExecFile.call(this, file, args, opts, cb);
    };
    cp.execFileSync = function (file, ...rest) {
        recordSpawn(file);
        const base = path.basename(String(file || ''));
        if (base === 'xcode-select' || base === 'xcodebuild' || base === 'xcrun') {
            throw new Error(`blocked in test: ${base}`);
        }
        return origExecFileSync.call(this, file, ...rest);
    };
    cp.spawn = function (file, ...rest) {
        recordSpawn(file);
        return origSpawn.call(this, file, ...rest);
    };
    cp.spawnSync = function (file, ...rest) {
        recordSpawn(file);
        return origSpawnSync.call(this, file, ...rest);
    };

    class EventEmitter {
        constructor() {
            this._listeners = [];
            this.event = (listener) => {
                this._listeners.push(listener);
                return { dispose: () => { this._listeners = this._listeners.filter((l) => l !== listener); } };
            };
        }
        fire(value) {
            for (const l of [...this._listeners]) { l(value); }
        }
        dispose() {
            this._listeners = [];
        }
    }

    class McpStdioServerDefinition {
        constructor(label, command, args, env, version) {
            this.label = label;
            this.command = command;
            this.args = args || [];
            this.env = env || {};
            this.version = version;
            this.cwd = undefined;
        }
    }

    const registeredMcpProviders = [];
    const registeredCommands = new Map();
    const watchers = [];
    const logs = [];
    const cursorRegisters = [];
    const cursorUnregisters = [];
    const contextSets = [];

    const noopDisposable = { dispose() {} };
    const makeUniversal = (name) => new Proxy(function () {}, {
        get(target, prop) {
            if (prop === 'then') { return undefined; }
            if (prop === 'dispose') { return () => undefined; }
            if (prop in target) { return target[prop]; }
            return makeUniversal(`${name}.${String(prop)}`);
        },
        apply() { return makeUniversal(`${name}()`); }
    });

    const vscodeStub = {
        EventEmitter,
        McpStdioServerDefinition,
        RelativePattern: class RelativePattern { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
        Range: class Range { constructor(a, b, c, d) { this.start = a; this.end = b; this.c = c; this.d = d; } },
        Position: class Position { constructor(line, character) { this.line = line; this.character = character; } },
        Diagnostic: class Diagnostic { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
        TextEdit: { replace: (range, newText) => ({ range, newText }) },
        CodeActionKind: { QuickFix: 'quickfix', SourceFixAll: 'source.fixAll' },
        ProgressLocation: { Notification: 15, Window: 10 },
        ThemeIcon: class ThemeIcon { constructor(id) { this.id = id; } },
        TreeItem: class TreeItem { constructor(label) { this.label = label; } },
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
        StatusBarAlignment: { Left: 1, Right: 2 },
        DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
        TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
        Uri: { file: (fsPath) => ({ fsPath, path: fsPath, scheme: 'file' }) },
        lm: {
            registerMcpServerDefinitionProvider: (id, provider) => {
                registeredMcpProviders.push({ id, provider });
                return noopDisposable;
            }
        },
        cursor: cfg.withCursor
            ? {
                mcp: {
                    registerServer: (config) => { cursorRegisters.push(config); },
                    unregisterServer: (name) => { cursorUnregisters.push(name); }
                }
            }
            : undefined,
        workspace: {
            isTrusted: cfg.isTrusted !== false,
            workspaceFolders: cfg.workspacePath
                ? [{ uri: { fsPath: cfg.workspacePath, path: cfg.workspacePath, scheme: 'file' }, name: path.basename(cfg.workspacePath), index: 0 }]
                : [],
            textDocuments: [],
            getConfiguration: () => ({
                get: (_k, def) => def,
                inspect: () => undefined,
                update: async () => undefined
            }),
            createFileSystemWatcher: (glob) => {
                const createEmitter = new EventEmitter();
                const changeEmitter = new EventEmitter();
                const deleteEmitter = new EventEmitter();
                const watcher = {
                    glob,
                    disposed: false,
                    onDidCreate: createEmitter.event,
                    onDidChange: changeEmitter.event,
                    onDidDelete: deleteEmitter.event,
                    _fireCreate: (uri) => createEmitter.fire(uri),
                    dispose() { this.disposed = true; }
                };
                watchers.push(watcher);
                return watcher;
            },
            onDidChangeConfiguration: () => noopDisposable,
            onWillSaveTextDocument: () => noopDisposable,
            onDidSaveTextDocument: () => noopDisposable,
            onDidOpenTextDocument: () => noopDisposable,
            onDidCloseTextDocument: () => noopDisposable,
            onDidChangeTextDocument: () => noopDisposable,
            onDidCreateFiles: () => noopDisposable,
            onDidDeleteFiles: () => noopDisposable,
            onDidRenameFiles: () => noopDisposable,
            onDidChangeWorkspaceFolders: () => noopDisposable,
            onDidGrantWorkspaceTrust: () => noopDisposable,
            findFiles: async () => []
        },
        window: {
            createOutputChannel: () => ({
                appendLine: (line) => logs.push(line),
                show: () => undefined,
                dispose: () => undefined
            }),
            createTreeView: () => ({ dispose() {}, onDidChangeVisibility: () => noopDisposable }),
            registerTreeDataProvider: () => noopDisposable,
            registerWebviewViewProvider: () => noopDisposable,
            showInformationMessage: async () => undefined,
            showWarningMessage: async () => undefined,
            showErrorMessage: async () => undefined,
            onDidChangeActiveTextEditor: () => noopDisposable,
            onDidChangeVisibleTextEditors: () => noopDisposable,
            visibleTextEditors: [],
            activeTextEditor: undefined,
            createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} })
        },
        commands: {
            registerCommand: (id, handler) => {
                registeredCommands.set(id, handler);
                return noopDisposable;
            },
            executeCommand: async (id, ...args) => {
                if (id === 'setContext') {
                    contextSets.push({ key: args[0], value: args[1] });
                }
                return undefined;
            }
        },
        languages: {
            registerDocumentFormattingEditProvider: () => noopDisposable,
            registerCodeActionsProvider: () => noopDisposable,
            createDiagnosticCollection: () => ({ set() {}, delete() {}, clear() {}, dispose() {} }),
            getDiagnostics: () => []
        },
        tasks: {
            taskExecutions: [],
            registerTaskProvider: () => noopDisposable,
            onDidEndTask: () => noopDisposable,
            onDidEndTaskProcess: () => noopDisposable
        },
        debug: {
            activeDebugSession: undefined,
            registerDebugConfigurationProvider: () => noopDisposable,
            registerDebugAdapterTrackerFactory: () => noopDisposable,
            onDidStartDebugSession: () => noopDisposable,
            onDidTerminateDebugSession: () => noopDisposable,
            onDidChangeActiveDebugSession: () => noopDisposable
        },
        tests: {
            createTestController: () => ({
                items: { replace() {}, add() {}, forEach() {}, get() { return undefined; } },
                createRunProfile: () => noopDisposable,
                dispose: () => undefined
            })
        },
        extensions: {
            getExtension: () => undefined,
            onDidChange: () => noopDisposable
        },
        env: {
            clipboard: { writeText: async () => undefined }
        },
        Disposable: { from: (...items) => ({ dispose() { for (const i of items) { i?.dispose?.(); } } }) }
    };

    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
        if (request === 'vscode') { return 'vscode'; }
        if (request === 'vscode-languageclient/node') { return 'vscode-languageclient/node'; }
        return origResolve.call(this, request, ...rest);
    };
    require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeStub };
    require.cache['vscode-languageclient/node'] = { id: 'vscode-languageclient/node', filename: 'vscode-languageclient/node', loaded: true, exports: makeUniversal('lc') };

    const ext = require(path.join(OUT, 'extension.js'));
    const state = new Map();
    const context = {
        subscriptions: [],
        extensionPath: cfg.extensionPath,
        extensionUri: cfg.extensionUriFsPath ? { fsPath: cfg.extensionUriFsPath, path: cfg.extensionUriFsPath, scheme: 'file' } : undefined,
        extension: { packageJSON: { version: '4.2.0', repository: { url: 'https://github.com/de3z1e/vsxcode.git' } } },
        workspaceState: {
            get: (k, def) => (state.has(k) ? state.get(k) : def),
            update: async (k, v) => { state.set(k, v); },
            keys: () => [...state.keys()]
        },
        globalState: {
            get: (_k, def) => def,
            update: async () => undefined,
            keys: () => [],
            setKeysForSync: () => undefined
        }
    };

    ext.activate(context);

    const providerEntry = registeredMcpProviders.find((p) => p.id === 'vsxcode.mcp');
    let changeEvents = 0;
    if (providerEntry && providerEntry.provider.onDidChangeMcpServerDefinitions) {
        providerEntry.provider.onDidChangeMcpServerDefinitions(() => { changeEvents += 1; });
    }

    const defsBefore = providerEntry ? providerEntry.provider.provideMcpServerDefinitions() : null;
    const spawnsBeforeCreate = [...spawnedBinaries];

    let defsAfterCreate = null;
    if (cfg.createXcodeprojAfter) {
        const projDir = path.join(cfg.workspacePath, cfg.createXcodeprojAfter);
        fs.mkdirSync(projDir, { recursive: true });
        fs.writeFileSync(path.join(projDir, 'project.pbxproj'), '// !$*UTF8*$!\n{\n}\n');
        const projWatcher = watchers.find((w) => w.glob === '**/*.xcodeproj');
        if (projWatcher) {
            projWatcher._fireCreate({ fsPath: projDir, path: projDir, scheme: 'file' });
        }
        // Allow async launcher shim + Cursor registration to settle.
        await new Promise((r) => setTimeout(r, 150));
        defsAfterCreate = providerEntry ? providerEntry.provider.provideMcpServerDefinitions() : null;
    } else {
        await new Promise((r) => setTimeout(r, 100));
    }

    await ext.deactivate();

    const serializeDef = (d) => ({
        label: d.label,
        command: d.command,
        args: d.args,
        env: d.env,
        version: d.version,
        cwdFsPath: d.cwd && d.cwd.fsPath
    });

    return {
        registeredProviderIds: registeredMcpProviders.map((p) => p.id),
        defsBefore: Array.isArray(defsBefore) ? defsBefore.map(serializeDef) : defsBefore,
        defsAfterCreate: Array.isArray(defsAfterCreate) ? defsAfterCreate.map(serializeDef) : defsAfterCreate,
        changeEvents,
        spawnsBeforeCreate,
        spawnedBinaries,
        hasConnectAgentCmd: registeredCommands.has('vsxcode.connectAgent'),
        cursorRegisters,
        cursorUnregisters,
        contextSets,
        logs
    };
}

function runExtensionScenario(cfg, envExtra = {}) {
    const res = cp.spawnSync(process.execPath, [__filename, '--child-extension', JSON.stringify(cfg)], {
        encoding: 'utf8',
        env: { ...process.env, ...envExtra },
        timeout: 15000
    });
    if (res.status !== 0) {
        throw new Error(`Child scenario failed (exit ${res.status}): ${res.stderr || res.stdout}`);
    }
    return JSON.parse(res.stdout);
}

// ── 1. package.json manifest ─────────────────────────────────────────────────

function checkManifest() {
    console.log('package.json manifest contributions');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const providers = pkg.contributes?.mcpServerDefinitionProviders;
    report(
        Array.isArray(providers) && providers.length === 1
            && providers[0].id === 'vsxcode.mcp' && providers[0].label === 'VSXcode',
        'contributes mcpServerDefinitionProviders with id=vsxcode.mcp and label=VSXcode',
        JSON.stringify(providers)
    );
    report(
        pkg.contributes?.languageModelTools === undefined,
        'contributes zero duplicate languageModelTools'
    );

    const cmds = pkg.contributes?.commands || [];
    const connectCmd = cmds.find((c) => c.command === 'vsxcode.connectAgent');
    report(
        Boolean(connectCmd)
            && connectCmd.title === 'VSXcode: Connect AI Agent'
            && connectCmd.shortTitle === 'Connect AI Agent'
            && connectCmd.icon === '$(sparkle)',
        'contributes vsxcode.connectAgent command with sparkle icon'
    );

    const viewTitle = pkg.contributes?.menus?.['view/title'] || [];
    const navButtons = viewTitle.filter((m) => typeof m.group === 'string' && m.group.startsWith('navigation@'));
    const nav6 = viewTitle.find((m) => m.group === 'navigation@6');
    const agent1 = viewTitle.find((m) => m.group === '1_agent@1');
    const agent2 = viewTitle.find((m) => m.group === '1_agent@2');
    report(
        navButtons.length === 6
            && nav6?.command === 'vsxcode.connectAgent'
            && agent1?.command === 'vsxcode.copyFailureContext'
            && agent2?.command === 'vsxcode.sidebar.copyAgentPrompt',
        'keeps 6 nav buttons with connectAgent at navigation@6 and overflow commands at 1_agent@1..2',
        `nav=${navButtons.length}, nav6=${nav6?.command}, agent1=${agent1?.command}, agent2=${agent2?.command}`
    );

    const palette = pkg.contributes?.menus?.commandPalette || [];
    const connectPalette = palette.find((m) => m.command === 'vsxcode.connectAgent');
    report(
        connectPalette?.when === 'vsxcode.hasXcodeProject',
        'gates vsxcode.connectAgent in commandPalette on vsxcode.hasXcodeProject',
        connectPalette?.when
    );
}

// ── 2. connectAgentCommands.ts ───────────────────────────────────────────────

async function checkConnectAgentCommands(tmpRoot) {
    console.log('connectAgentCommands.ts helpers & live /bin/sh hook check');
    const trickyPath = "/Users/jane doe/o'clock/Library/Developer/VSCode/bin/vsxcode";

    const claude = buildClaudeCodeSetup(trickyPath);
    report(
        claude.binary === 'claude'
            && claude.args.includes('--scope') && claude.args[claude.args.indexOf('--scope') + 1] === 'local'
            && !claude.args.includes('project')
            && claude.args[claude.args.length - 2] === trickyPath
            && claude.args[claude.args.length - 1] === 'mcp'
            && claude.command.includes("--scope local vsxcode -- '/Users/jane doe/o'\\''clock/Library/Developer/VSCode/bin/vsxcode' mcp"),
        'buildClaudeCodeSetup uses --scope local and POSIX single-quoting for spaces/quotes',
        claude.command
    );

    const codex = buildCodexSetup(trickyPath);
    report(
        codex.binary === 'codex'
            && JSON.stringify(codex.args) === JSON.stringify(['mcp', 'add', 'vsxcode', '--', trickyPath, 'mcp'])
            && codex.command.includes("codex mcp add vsxcode -- '/Users/jane doe/o'\\''clock/Library/Developer/VSCode/bin/vsxcode' mcp"),
        'buildCodexSetup generates exact args and POSIX-quoted command'
    );

    const cursorJson = buildCursorMcpJsonSnippet('~/Library/Developer/VSCode/bin/vsxcode', '/Users/tester');
    const cursorParsed = JSON.parse(cursorJson);
    report(
        !cursorJson.includes('~')
            && cursorParsed.mcpServers?.vsxcode?.command === '/Users/tester/Library/Developer/VSCode/bin/vsxcode'
            && JSON.stringify(cursorParsed.mcpServers?.vsxcode?.args) === JSON.stringify(['mcp']),
        'buildCursorMcpJsonSnippet expands ~ to absolute path and uses cwd-routed ["mcp"] args',
        cursorParsed.mcpServers?.vsxcode?.command
    );

    const hookJson = buildClaudeHookSnippet(trickyPath);
    const hookParsed = JSON.parse(hookJson);
    const hookEntry = hookParsed.hooks?.PostToolUse?.[0];
    report(
        hookEntry?.matcher === 'Edit|Write'
            && hookEntry?.hooks?.[0]?.type === 'command'
            && hookEntry?.hooks?.[0]?.command === buildClaudeHookCommand(trickyPath),
        'buildClaudeHookSnippet produces valid ~/.claude/settings.json PostToolUse JSON'
    );

    // Live /bin/sh verification of exit-code mapping (0->0, 1->2 with stderr preserved, 2->0) with spaces + single quote in path
    const stubDir = path.join(tmpRoot, "stub o'clock dir");
    fs.mkdirSync(stubDir, { recursive: true });
    const stubBin = path.join(stubDir, 'vsxcode');
    fs.writeFileSync(
        stubBin,
        '#!/bin/sh\nif [ "$1" = "check" ]; then\n  printf "%s\\n" "$STUB_STDERR" >&2\n  exit "$STUB_EXIT"\nfi\nexit 99\n',
        { mode: 0o755 }
    );
    fs.chmodSync(stubBin, 0o755);
    const hookCmd = buildClaudeHookCommand(stubBin);

    const runHook = (stubExit, stubStderr = '') => cp.spawnSync('/bin/sh', ['-c', hookCmd], {
        encoding: 'utf8',
        env: { ...process.env, STUB_EXIT: String(stubExit), STUB_STDERR: stubStderr }
    });
    const r0 = runHook(0, '');
    const r1 = runHook(1, 'Sources/App.swift:12:5: error: cannot find missing in scope');
    const r2 = runHook(2, 'NOT_A_GIT_REPO');
    report(
        r0.status === 0 && r1.status === 2 && r1.stderr.includes('cannot find missing in scope') && r2.status === 0,
        'live /bin/sh PostToolUse hook maps exit 0->0, 1->2 (preserving stderr), 2->0 even with spaces/quotes in path',
        `0->${r0.status}, 1->${r1.status}, 2->${r2.status}`
    );

    const checkCmd = buildCheckCliCommand(trickyPath);
    report(
        checkCmd === "'/Users/jane doe/o'\\''clock/Library/Developer/VSCode/bin/vsxcode' check --json",
        'buildCheckCliCommand produces POSIX-quoted check --json command'
    );

    // findAgentCliBinary
    const nonExec = path.join(tmpRoot, 'not-exec');
    fs.writeFileSync(nonExec, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    const fakeHome = path.join(tmpRoot, 'fake-cli-home');
    const syntheticCli = 'vsxcode-test-cli';
    const localBin = path.join(fakeHome, '.local', 'bin', syntheticCli);
    fs.mkdirSync(path.dirname(localBin), { recursive: true });
    fs.writeFileSync(localBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(localBin, 0o755);

    const failWhich = (_file, _args, _opts, cb) => cb(new Error('not found'), '', '');
    const hitWhich = (file, args, _opts, cb) => {
        if (file === 'which' && args[0] === syntheticCli) {
            cb(null, `${stubBin}\n`, '');
            return;
        }
        cb(new Error('not found'), '', '');
    };
    const okOverride = await findAgentCliBinary(syntheticCli, stubBin, { homedir: fakeHome, execFileImpl: failWhich });
    const missingOverride = await findAgentCliBinary(syntheticCli, path.join(tmpRoot, 'does-not-exist'), { homedir: fakeHome, execFileImpl: failWhich });
    const dirOverride = await findAgentCliBinary(syntheticCli, stubDir, { homedir: fakeHome, execFileImpl: failWhich });
    const nonExecOverride = await findAgentCliBinary(syntheticCli, nonExec, { homedir: fakeHome, execFileImpl: failWhich });
    const discoveredWhich = await findAgentCliBinary(syntheticCli, undefined, { homedir: fakeHome, execFileImpl: hitWhich });
    const discoveredHome = await findAgentCliBinary(syntheticCli, undefined, { homedir: fakeHome, execFileImpl: failWhich });
    report(
        okOverride === stubBin
            && missingOverride === null
            && dirOverride === null
            && nonExecOverride === null
            && discoveredWhich === stubBin
            && discoveredHome === localBin,
        'findAgentCliBinary honors envOverride strictly without fallback, resolves custom callback which, and discovers ~/.local/bin fallback',
        JSON.stringify({ okOverride: Boolean(okOverride), missingOverride, dirOverride, nonExecOverride, discoveredWhich: discoveredWhich === stubBin, discoveredHome: discoveredHome === localBin })
    );

    // parseXcodeMcpStatus
    const stDisabled = parseXcodeMcpStatus('{"openWorkspaces": [], "permission": {"enabled": false, "unsafeAlwaysAllowAllAgents": false}, "running": false}', 0);
    const stEnabled = parseXcodeMcpStatus('{"openWorkspaces": ["/tmp/App.xcodeproj"], "permission": {"enabled": true, "unsafeAlwaysAllowAllAgents": false}, "running": true}', 0);
    const stUnsafe = parseXcodeMcpStatus('{"openWorkspaces": [], "permission": {"enabled": false, "unsafeAlwaysAllowAllAgents": true}, "running": false}', 0);
    const stExitErr = parseXcodeMcpStatus('{"running": true}', 1);
    const stMalformed = parseXcodeMcpStatus('not json', 0);
    const stUnrelated = parseXcodeMcpStatus('{"hello": "world"}', 0);
    report(
        stDisabled.available === true && stDisabled.enabled === false && stDisabled.running === false && stDisabled.openWorkspaces.length === 0
            && stEnabled.available === true && stEnabled.enabled === true && stEnabled.running === true && stEnabled.openWorkspaces[0] === '/tmp/App.xcodeproj'
            && stUnsafe.available === true && stUnsafe.enabled === true
            && stExitErr.available === false
            && stMalformed.available === false
            && stUnrelated.available === false,
        'parseXcodeMcpStatus handles disabled, enabled/running, unsafeAlwaysAllow, exit error, malformed, and unrelated JSON'
    );
}

// ── 3. cursorMcp.ts ──────────────────────────────────────────────────────────

async function checkCursorMcp(tmpRoot) {
    console.log('cursorMcp.ts feature detection & lifecycle races');
    const launcher = path.join(tmpRoot, 'cursor-launcher');
    fs.writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // 3a. Catch-all function-Proxy host (like extension-harness.js & run-records-check.js)
    const makeProxy = (name) => new Proxy(function () {}, {
        get(target, prop) {
            if (prop === 'then') { return undefined; }
            if (prop in target) { return target[prop]; }
            return makeProxy(`${name}.${String(prop)}`);
        },
        apply() { return makeProxy(`${name}()`); }
    });
    const proxyHost = makeProxy('vscode');
    report(
        getCursorMcpApi(proxyHost) === undefined
            && getCursorMcpApi({ cursor: undefined }) === undefined
            && getCursorMcpApi({ cursor: { mcp: { registerServer() {} } } }) === undefined,
        'getCursorMcpApi rejects catch-all function Proxies and partial/undefined objects'
    );

    // 3b. Normal register + idempotent unregister
    const regCalls = [];
    const unregCalls = [];
    const logs = [];
    const cursorHost = {
        cursor: {
            mcp: {
                registerServer: (cfg) => { regCalls.push(cfg); },
                unregisterServer: (name) => { unregCalls.push(name); }
            }
        }
    };
    const h1 = startCursorMcpRegistration(cursorHost, {
        projectRoot: '/tmp/MyApp',
        launcherShimReady: Promise.resolve(launcher),
        isCancelled: () => false,
        log: (m) => logs.push(m)
    });
    const ready1 = await h1.ready;
    const regDuring = h1.isRegistered();
    await h1.dispose();
    const regAfter = h1.isRegistered();
    await h1.dispose(); // idempotent
    report(
        ready1 === true
            && regDuring === true
            && regAfter === false
            && regCalls.length === 1
            && regCalls[0].name === CURSOR_MCP_SERVER_NAME
            && regCalls[0].server.command === launcher
            && JSON.stringify(regCalls[0].server.args) === JSON.stringify(['mcp', '--workspace', '/tmp/MyApp'])
            && unregCalls.length === 1 && unregCalls[0] === CURSOR_MCP_SERVER_NAME
            && logs.every((l) => l.startsWith('[agent]') && !/could not write|restart failed/.test(l)),
        'registers once, tracks isRegistered(), unregisters once idempotently, and uses safe [agent] logs'
    );

    // 3c. Failed launcher shim (undefined or missing on disk) -> never registers, never unregisters
    regCalls.length = 0;
    unregCalls.length = 0;
    const hFailUndef = startCursorMcpRegistration(cursorHost, {
        projectRoot: '/tmp/MyApp',
        launcherShimReady: Promise.resolve(undefined),
        isCancelled: () => false,
        log: (m) => logs.push(m)
    });
    const hFailMissing = startCursorMcpRegistration(cursorHost, {
        projectRoot: '/tmp/MyApp',
        launcherShimReady: Promise.resolve(path.join(tmpRoot, 'missing-shim')),
        isCancelled: () => false,
        log: (m) => logs.push(m)
    });
    const rUndef = await hFailUndef.ready;
    const rMissing = await hFailMissing.ready;
    await hFailUndef.dispose();
    await hFailMissing.dispose();
    report(
        rUndef === false && rMissing === false && regCalls.length === 0 && unregCalls.length === 0,
        'skips Cursor registration and unregister when launcher shim is undefined or missing on disk'
    );

    // 3d. Mid-startup deactivate while awaiting launcherShimReady
    let resolveShim;
    const deferredShim = new Promise((r) => { resolveShim = r; });
    let cancelled = false;
    const hCancelEarly = startCursorMcpRegistration(cursorHost, {
        projectRoot: '/tmp/MyApp',
        launcherShimReady: deferredShim,
        isCancelled: () => cancelled,
        log: (m) => logs.push(m)
    });
    cancelled = true;
    const disposeEarly = hCancelEarly.dispose();
    resolveShim(launcher);
    const rEarly = await hCancelEarly.ready;
    await disposeEarly;
    report(
        rEarly === false && regCalls.length === 0 && unregCalls.length === 0,
        'cancelling while launcherShimReady is pending skips both registerServer and unregisterServer'
    );

    // 3e. Mid-startup deactivate while async registerServer is in flight
    let resolveAsyncReg;
    const asyncRegCalls = [];
    const asyncUnregCalls = [];
    const slowCursorHost = {
        cursor: {
            mcp: {
                registerServer: (cfg) => {
                    asyncRegCalls.push(cfg);
                    return new Promise((r) => { resolveAsyncReg = r; });
                },
                unregisterServer: (name) => { asyncUnregCalls.push(name); }
            }
        }
    };
    let cancelledMid = false;
    const hCancelMid = startCursorMcpRegistration(slowCursorHost, {
        projectRoot: '/tmp/MyApp',
        launcherShimReady: Promise.resolve(launcher),
        isCancelled: () => cancelledMid,
        log: (m) => logs.push(m)
    });
    await new Promise((r) => setTimeout(r, 20));
    cancelledMid = true;
    const disposeMid = hCancelMid.dispose();
    resolveAsyncReg();
    const rMid = await hCancelMid.ready;
    await disposeMid;
    await hCancelMid.dispose();
    report(
        rMid === false && asyncRegCalls.length === 1 && asyncUnregCalls.length === 1 && asyncUnregCalls[0] === CURSOR_MCP_SERVER_NAME,
        'cancelling while async registerServer is in flight immediately unregisters once (no double unregister)'
    );

    // 3f. registerServer throws synchronously -> caught, never calls unregisterServer
    const throwUnreg = [];
    const throwingHost = {
        cursor: {
            mcp: {
                registerServer: () => { throw new Error('cursor busy'); },
                unregisterServer: (name) => { throwUnreg.push(name); }
            }
        }
    };
    const hThrow = startCursorMcpRegistration(throwingHost, {
        projectRoot: '/tmp/MyApp',
        launcherShimReady: Promise.resolve(launcher),
        isCancelled: () => false,
        log: (m) => logs.push(m)
    });
    const rThrow = await hThrow.ready;
    await hThrow.dispose();
    report(
        rThrow === false && throwUnreg.length === 0,
        'sync throw from registerServer is caught cleanly and never calls unregisterServer'
    );
}

// ── 4. Compiled out/extension.js activation scenarios (isolated children) ────

function checkExtensionActivation(tmpRoot) {
    console.log('compiled out/extension.js activation (isolated child processes)');
    const binDir = path.join(tmpRoot, 'ext-bin');
    const socketsDir = path.join(tmpRoot, 'ext-sockets');
    const formatDir = path.join(tmpRoot, 'ext-format');
    const childEnv = {
        VSXCODE_BIN_DIR: binDir,
        VSXCODE_SOCKETS_DIR: socketsDir,
        VSXCODE_FORMAT_DIR: formatDir
    };

    // 4a. Empty workspace (no workspaceFolders)
    const emptyRes = runExtensionScenario({
        workspacePath: null,
        extensionPath: ROOT,
        withCursor: true
    }, childEnv);
    const emptyXcodeSpawns = emptyRes.spawnedBinaries.filter((b) => b === 'xcode-select' || b === 'xcodebuild');
    report(
        emptyRes.registeredProviderIds.includes('vsxcode.mcp')
            && Array.isArray(emptyRes.defsBefore) && emptyRes.defsBefore.length === 0
            && emptyXcodeSpawns.length === 0
            && emptyRes.cursorRegisters.length === 0
            && emptyRes.cursorUnregisters.length === 0,
        'empty workspace registers vsxcode.mcp returning [], spawns zero xcode tools, and never unregisters Cursor',
        `spawns=${JSON.stringify(emptyXcodeSpawns)}, cursorUnreg=${emptyRes.cursorUnregisters.length}`
    );

    // 4b. Non-Xcode workspace deactivated without ever adding .xcodeproj
    const nonXcodeWs = path.join(tmpRoot, 'non-xcode-ws');
    fs.mkdirSync(nonXcodeWs, { recursive: true });
    fs.writeFileSync(path.join(nonXcodeWs, 'README.md'), 'plain repo\n');
    const nonXcodeRes = runExtensionScenario({
        workspacePath: nonXcodeWs,
        extensionPath: ROOT,
        withCursor: true
    }, childEnv);
    const nonXcodeSpawns = nonXcodeRes.spawnedBinaries.filter((b) => b === 'xcode-select' || b === 'xcodebuild');
    report(
        nonXcodeRes.registeredProviderIds.includes('vsxcode.mcp')
            && Array.isArray(nonXcodeRes.defsBefore) && nonXcodeRes.defsBefore.length === 0
            && nonXcodeSpawns.length === 0
            && nonXcodeRes.cursorRegisters.length === 0
            && nonXcodeRes.cursorUnregisters.length === 0,
        'non-Xcode workspace spawns zero xcode-select/xcodebuild and never calls Cursor unregisterServer on deactivate',
        `spawns=${JSON.stringify(nonXcodeSpawns)}, cursorUnreg=${nonXcodeRes.cursorUnregisters.length}`
    );

    // 4c. Non-Xcode workspace -> late .xcodeproj creation (with missing extensionPath, using extensionUri fallback!)
    const lateWs = path.join(tmpRoot, 'late-xcodeproj-ws');
    fs.mkdirSync(lateWs, { recursive: true });
    const lateRes = runExtensionScenario({
        workspacePath: lateWs,
        extensionPath: undefined,
        extensionUriFsPath: ROOT,
        withCursor: true,
        createXcodeprojAfter: 'Apps/Demo.xcodeproj'
    }, childEnv);
    const spawnsBefore = lateRes.spawnsBeforeCreate.filter((b) => b === 'xcode-select' || b === 'xcodebuild');
    const def = lateRes.defsAfterCreate && lateRes.defsAfterCreate[0];
    const expectedCli = path.join(ROOT, 'out', 'cli', 'vsxcodeCli.js');
    const expectedLauncher = path.join(binDir, 'vsxcode');
    report(
        spawnsBefore.length === 0
            && Array.isArray(lateRes.defsBefore) && lateRes.defsBefore.length === 0
            && lateRes.changeEvents === 1
            && lateRes.defsAfterCreate.length === 1
            && def.label === 'VSXcode'
            && def.command === process.execPath
            && JSON.stringify(def.args) === JSON.stringify([expectedCli, 'mcp', '--workspace', lateWs])
            && def.env.ELECTRON_RUN_AS_NODE === '1'
            && def.cwdFsPath === lateWs
            && lateRes.hasConnectAgentCmd === true
            && lateRes.cursorRegisters.length === 1
            && lateRes.cursorRegisters[0].server.command === expectedLauncher
            && lateRes.cursorUnregisters.length === 1 && lateRes.cursorUnregisters[0] === 'vsxcode',
        'late .xcodeproj creation fires onDidChangeMcpServerDefinitions, uses extensionUri fallback, registers Copilot + Cursor, and cleans up on deactivate',
        `changeEvents=${lateRes.changeEvents}, cursorReg=${lateRes.cursorRegisters.length}, cursorUnreg=${lateRes.cursorUnregisters.length}`
    );

    // 4d. Xcode workspace with neither extensionPath nor extensionUri -> returns [] and skips Cursor without ENOENT
    const noRootWs = path.join(tmpRoot, 'no-extroot-ws');
    fs.mkdirSync(path.join(noRootWs, 'App.xcodeproj'), { recursive: true });
    fs.writeFileSync(path.join(noRootWs, 'App.xcodeproj', 'project.pbxproj'), '// !$*UTF8*$!\n{\n}\n');
    const noRootRes = runExtensionScenario({
        workspacePath: noRootWs,
        extensionPath: undefined,
        extensionUriFsPath: undefined,
        withCursor: true
    }, childEnv);
    report(
        Array.isArray(noRootRes.defsBefore) && noRootRes.defsBefore.length === 0
            && noRootRes.cursorRegisters.length === 0
            && noRootRes.cursorUnregisters.length === 0,
        'missing both extensionPath and extensionUri returns [] for Copilot and skips Cursor cleanly'
    );
}

// ── 5. connectAgent.ts QuickPick UX & safety checks ──────────────────────────

async function checkConnectAgentPicker(tmpRoot) {
    console.log('connectAgent.ts QuickPick behavior & zero-repo-file invariants');

    // Load connectAgent.js with a minimal fake vscode in require.cache (it accepts vscodeApi injection too).
    const Module = require('module');
    const origResolve = Module._resolveFilename;
    const hadVscode = 'vscode' in require.cache;
    const prevVscode = require.cache.vscode;
    Module._resolveFilename = function (request, ...rest) {
        return request === 'vscode' ? 'vscode' : origResolve.call(this, request, ...rest);
    };
    require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: {} };
    const { showConnectAgentPicker } = require(path.join(OUT, 'agent', 'connectAgent.js'));
    Module._resolveFilename = origResolve;
    if (hadVscode) { require.cache.vscode = prevVscode; } else { delete require.cache.vscode; }

    const projectRoot = path.join(tmpRoot, 'picker-repo');
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'App.swift'), 'struct App {}\n');
    const repoBefore = listTree(projectRoot);

    const launcher = path.join(tmpRoot, 'picker-vsxcode');
    fs.writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(launcher, 0o755);

    const fakeClaudeBin = path.join(tmpRoot, 'fake-claude');
    fs.writeFileSync(fakeClaudeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(fakeClaudeBin, 0o755);

    const fakeCodexBin = path.join(tmpRoot, 'fake-codex');
    fs.writeFileSync(fakeCodexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(fakeCodexBin, 0o755);

    function createMockVscode({ onShow, withCursor = false, infoChoice = undefined, warnChoice = undefined }) {
        const clipboard = [];
        const infos = [];
        const warnings = [];
        const executed = [];
        const openedDocs = [];
        let quickPickRef;

        const api = {
            Uri: { file: (fsPath) => ({ fsPath, path: fsPath, scheme: 'file' }) },
            lm: { registerMcpServerDefinitionProvider: () => ({ dispose() {} }) },
            McpStdioServerDefinition: function () {},
            cursor: withCursor ? { mcp: { registerServer() {}, unregisterServer() {} } } : undefined,
            env: {
                clipboard: {
                    writeText: async (text) => { clipboard.push(text); }
                }
            },
            commands: {
                executeCommand: async (id, ...args) => { executed.push({ id, args }); }
            },
            workspace: {
                openTextDocument: async (uri) => {
                    openedDocs.push(uri.fsPath);
                    return { uri };
                }
            },
            window: {
                showInformationMessage: async (msg, ...buttons) => {
                    infos.push({ msg, buttons });
                    return infoChoice;
                },
                showWarningMessage: async (msg, ...buttons) => {
                    warnings.push({ msg, buttons });
                    return warnChoice;
                },
                showTextDocument: async () => undefined,
                createQuickPick: () => {
                    let _items = [];
                    let _disposed = false;
                    let mutatedAfterDispose = false;
                    const acceptListeners = [];
                    const hideListeners = [];
                    const qp = {
                        title: '',
                        placeholder: '',
                        matchOnDescription: false,
                        matchOnDetail: false,
                        selectedItems: [],
                        activeItems: [],
                        get items() { return _items; },
                        set items(val) {
                            if (_disposed) {
                                mutatedAfterDispose = true;
                                throw new Error('mutated disposed QuickPick');
                            }
                            _items = val;
                        },
                        get disposed() { return _disposed; },
                        get mutatedAfterDispose() { return mutatedAfterDispose; },
                        onDidAccept: (fn) => { acceptListeners.push(fn); return { dispose() {} }; },
                        onDidHide: (fn) => { hideListeners.push(fn); return { dispose() {} }; },
                        show: () => { onShow(qp, acceptListeners, hideListeners); },
                        hide: () => { for (const fn of [...hideListeners]) { fn(); } },
                        dispose: () => { _disposed = true; },
                        _selectById: (id) => {
                            const match = _items.find((i) => i.id === id);
                            if (!match) { throw new Error(`missing item ${id}`); }
                            qp.selectedItems = [match];
                            for (const fn of [...acceptListeners]) { fn(); }
                        }
                    };
                    quickPickRef = qp;
                    return qp;
                }
            }
        };
        return { api, clipboard, infos, warnings, executed, openedDocs, getQuickPick: () => quickPickRef };
    }

    const prevClaudeEnv = process.env.VSXCODE_CLAUDE_PATH;
    const prevCodexEnv = process.env.VSXCODE_CODEX_PATH;
    try {
        // 5a. Claude Code one-click passes { cwd: projectRoot } and --scope local
        process.env.VSXCODE_CLAUDE_PATH = fakeClaudeBin;
        const execCalls = [];
        const mockExec = (file, args, opts, cb) => {
            execCalls.push({ file, args, cwd: opts?.cwd, signal: opts?.signal });
            if (file === 'xcrun') {
                setImmediate(() => cb(null, '{"openWorkspaces":[],"permission":{"enabled":false,"unsafeAlwaysAllowAllAgents":false},"running":false}', ''));
                return {};
            }
            setImmediate(() => cb(null, 'Added stdio MCP server vsxcode', ''));
            return {};
        };
        const m1 = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('claude-add')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => true,
            log: () => {},
            execFileImpl: mockExec,
            homedir: path.join(tmpRoot, 'home-a'),
            vscodeApi: m1.api
        });
        const claudeCall = execCalls.find((c) => c.file === fakeClaudeBin);
        report(
            Boolean(claudeCall)
                && claudeCall.cwd === projectRoot
                && JSON.stringify(claudeCall.args) === JSON.stringify(['mcp', 'add', '--scope', 'local', 'vsxcode', '--', launcher, 'mcp'])
                && m1.infos.some((i) => i.msg.includes('registered MCP server "vsxcode" for Claude Code')),
            'claude-add executes claude mcp add --scope local with cwd === projectRoot',
            claudeCall ? `cwd=${claudeCall.cwd}` : 'not called'
        );

        // 5b. Codex one-click passes { cwd: projectRoot }
        process.env.VSXCODE_CODEX_PATH = fakeCodexBin;
        execCalls.length = 0;
        const m2 = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('codex-add')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => true,
            log: () => {},
            execFileImpl: mockExec,
            homedir: path.join(tmpRoot, 'home-a'),
            vscodeApi: m2.api
        });
        const codexCall = execCalls.find((c) => c.file === fakeCodexBin);
        report(
            Boolean(codexCall)
                && codexCall.cwd === projectRoot
                && JSON.stringify(codexCall.args) === JSON.stringify(['mcp', 'add', 'vsxcode', '--', launcher, 'mcp']),
            'codex-add executes codex mcp add with cwd === projectRoot'
        );

        // 5c. Failed launcher shim -> refuses to execute claude, warns and copies command
        execCalls.length = 0;
        const m3 = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('claude-add')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(undefined),
            isTrusted: () => true,
            log: () => {},
            execFileImpl: mockExec,
            homedir: path.join(tmpRoot, 'home-a'),
            vscodeApi: m3.api
        });
        report(
            !execCalls.some((c) => c.file === fakeClaudeBin)
                && m3.warnings.some((w) => w.msg.includes('launcher shim is unavailable'))
                && m3.clipboard.length === 1 && m3.clipboard[0].includes('claude mcp add --scope local'),
            'failed launcherShimReady refuses to spawn claude, warns, and copies fallback command'
        );

        // 5d. Untrusted workspace -> zero xcrun calls, zero claude spawns, warns and copies command
        execCalls.length = 0;
        const m4 = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('claude-add')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => false,
            log: () => {},
            execFileImpl: mockExec,
            homedir: path.join(tmpRoot, 'home-a'),
            vscodeApi: m4.api
        });
        report(
            execCalls.length === 0
                && m4.warnings.some((w) => w.msg.includes('not trusted'))
                && m4.clipboard.length === 1,
            'untrusted workspace skips xcrun probe, refuses to spawn claude, and copies command'
        );

        // 5e. Missing claude binary via env override -> copies command + info message without spawning
        process.env.VSXCODE_CLAUDE_PATH = path.join(tmpRoot, 'missing-claude-bin');
        execCalls.length = 0;
        const m5 = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('claude-add')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => true,
            log: () => {},
            execFileImpl: mockExec,
            homedir: path.join(tmpRoot, 'home-a'),
            vscodeApi: m5.api
        });
        report(
            !execCalls.some((c) => c.file.includes('claude'))
                && m5.clipboard.length === 1 && m5.clipboard[0].includes('claude mcp add --scope local')
                && m5.infos.some((i) => i.msg.includes('not found')),
            'missing claude binary falls back cleanly to clipboard copy + info notice'
        );

        // 5f. "already exists" stderr -> friendly info notice (not error warning)
        process.env.VSXCODE_CLAUDE_PATH = fakeClaudeBin;
        const alreadyExistsExec = (file, _args, _opts, cb) => {
            if (file === 'xcrun') {
                setImmediate(() => cb(new Error('no xcode'), '', ''));
                return {};
            }
            const err = Object.assign(new Error('exit 1'), { code: 1 });
            setImmediate(() => cb(err, '', 'Error: MCP server vsxcode already exists in local config'));
            return {};
        };
        const m6 = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('claude-add')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => true,
            log: () => {},
            execFileImpl: alreadyExistsExec,
            homedir: path.join(tmpRoot, 'home-a'),
            vscodeApi: m6.api
        });
        report(
            m6.infos.some((i) => i.msg.includes('already registered')) && m6.warnings.length === 0,
            'handles "already exists" stderr with a friendly info notice'
        );

        // 5g. Non-existent ~/.cursor/mcp.json -> copies snippet, zero ENOENT, does NOT offer Open button, never creates file
        const missingCursorHome = path.join(tmpRoot, 'home-no-cursor');
        fs.mkdirSync(missingCursorHome, { recursive: true });
        const m7 = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('cursor')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => false,
            log: () => {},
            execFileImpl: mockExec,
            homedir: missingCursorHome,
            vscodeApi: m7.api
        });
        const copiedCursor = JSON.parse(m7.clipboard[0]);
        report(
            copiedCursor.mcpServers?.vsxcode?.command === launcher
                && !m7.clipboard[0].includes('~')
                && !fs.existsSync(path.join(missingCursorHome, '.cursor', 'mcp.json'))
                && m7.infos.length === 1 && m7.infos[0].buttons.length === 0,
            'missing ~/.cursor/mcp.json copies expanded snippet without offering Open or creating the file'
        );

        // 5h. Existing ~/.cursor/mcp.json -> offers Open button and opens without modifying file
        const existingCursorHome = path.join(tmpRoot, 'home-with-cursor');
        const cursorFile = path.join(existingCursorHome, '.cursor', 'mcp.json');
        fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
        fs.writeFileSync(cursorFile, '{"mcpServers":{}}\n');
        const m8 = createMockVscode({
            onShow: (qp) => setImmediate(() => qp._selectById('cursor')),
            infoChoice: 'Open ~/.cursor/mcp.json'
        });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => false,
            log: () => {},
            execFileImpl: mockExec,
            homedir: existingCursorHome,
            vscodeApi: m8.api
        });
        report(
            m8.infos[0].buttons.includes('Open ~/.cursor/mcp.json')
                && m8.openedDocs.includes(cursorFile)
                && fs.readFileSync(cursorFile, 'utf8') === '{"mcpServers":{}}\n',
            'existing ~/.cursor/mcp.json offers Open button and never mutates the file'
        );

        // 5i. Early QuickPick hide aborts slow xcrun probe and never mutates disposed QuickPick
        let probeSignal;
        let finishSlowProbe;
        const slowProbeExec = (file, _args, opts, cb) => {
            if (file === 'xcrun') {
                probeSignal = opts?.signal;
                finishSlowProbe = () => cb(null, '{"openWorkspaces":[],"permission":{"enabled":true,"unsafeAlwaysAllowAllAgents":false},"running":true}', '');
            }
            return {};
        };
        const m9 = createMockVscode({
            onShow: (qp) => {
                // Immediately dismiss QuickPick before slow xcrun finishes
                setImmediate(() => qp.hide());
            }
        });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => true,
            log: () => {},
            execFileImpl: slowProbeExec,
            homedir: missingCursorHome,
            vscodeApi: m9.api
        });
        const abortedOnHide = Boolean(probeSignal && probeSignal.aborted);
        if (finishSlowProbe) { finishSlowProbe(); }
        await new Promise((r) => setTimeout(r, 30));
        report(
            abortedOnHide && m9.getQuickPick().disposed === true && m9.getQuickPick().mutatedAfterDispose === false,
            'early QuickPick hide aborts xcrun probe and never mutates a disposed QuickPick'
        );

        // 5j. Shortcut commands delegate to existing commands
        const m10 = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('copy-failure-context')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => false,
            log: () => {},
            execFileImpl: mockExec,
            homedir: missingCursorHome,
            vscodeApi: m10.api
        });
        const m11 = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('copy-agent-prompt')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => false,
            log: () => {},
            execFileImpl: mockExec,
            homedir: missingCursorHome,
            vscodeApi: m11.api
        });
        report(
            m10.executed.some((e) => e.id === 'vsxcode.copyFailureContext')
                && m11.executed.some((e) => e.id === 'vsxcode.sidebar.copyAgentPrompt'),
            'picker shortcuts delegate to vsxcode.copyFailureContext and vsxcode.sidebar.copyAgentPrompt'
        );

        // 5k. Cursor auto-registered mode + hook + check-cli + error fallback Copy Command + live xcrun update preserving activeItems
        const mAutoCursor = createMockVscode({
            withCursor: true,
            infoChoice: 'Copy ~/.cursor/mcp.json Snippet',
            onShow: (qp) => setImmediate(() => qp._selectById('cursor'))
        });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => false,
            log: () => {},
            execFileImpl: mockExec,
            homedir: missingCursorHome,
            vscodeApi: mAutoCursor.api
        });
        const cursorItem = mAutoCursor.getQuickPick().items.find((i) => i.id === 'cursor');
        report(
            cursorItem?.description === 'Auto-registered'
                && mAutoCursor.infos.some((i) => i.msg.includes('auto-registered in Cursor'))
                && mAutoCursor.clipboard.length === 1 && JSON.parse(mAutoCursor.clipboard[0]).mcpServers?.vsxcode?.command === launcher,
            'Cursor auto-registered mode shows Auto-registered and optional snippet copy'
        );

        // Failed Cursor registration with cursor.mcp present falls back to ~/.cursor/mcp.json snippet copy, and duplicate onDidAccept runs once
        const mFailedCursor = createMockVscode({
            withCursor: true,
            onShow: (qp, acceptListeners) => setImmediate(() => {
                const match = qp.items.find((i) => i.id === 'cursor');
                qp.selectedItems = [match];
                // Simulate duplicate accept before hide finishes
                for (const fn of [...acceptListeners]) { fn(); fn(); }
            })
        });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => false,
            isCursorMcpRegistered: () => false,
            log: () => {},
            execFileImpl: mockExec,
            homedir: missingCursorHome,
            vscodeApi: mFailedCursor.api
        });
        const failedCursorItem = mFailedCursor.getQuickPick().items.find((i) => i.id === 'cursor');
        report(
            failedCursorItem?.description === 'User config (~/.cursor/mcp.json)'
                && mFailedCursor.clipboard.length === 1
                && mFailedCursor.infos.length === 1,
            'failed Cursor registration shows snippet fallback and guards against duplicate onDidAccept'
        );

        const mHook = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('claude-hook')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => false,
            log: () => {},
            execFileImpl: mockExec,
            homedir: missingCursorHome,
            vscodeApi: mHook.api
        });
        const mCheckCli = createMockVscode({ onShow: (qp) => setImmediate(() => qp._selectById('check-cli')) });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => false,
            log: () => {},
            execFileImpl: mockExec,
            homedir: missingCursorHome,
            vscodeApi: mCheckCli.api
        });
        report(
            JSON.parse(mHook.clipboard[0]).hooks?.PostToolUse?.[0]?.matcher === 'Edit|Write'
                && mCheckCli.clipboard[0].endsWith(' check --json'),
            'claude-hook and check-cli copy expected payloads to clipboard'
        );

        process.env.VSXCODE_CLAUDE_PATH = fakeClaudeBin;
        const failExec = (file, _args, _opts, cb) => {
            if (file === 'xcrun') {
                setImmediate(() => cb(null, '{"openWorkspaces":["/tmp/A.xcodeproj"],"permission":{"enabled":true,"unsafeAlwaysAllowAllAgents":false},"running":true}', ''));
                return {};
            }
            const err = Object.assign(new Error('exit 1'), { code: 1 });
            setImmediate(() => cb(err, '', 'permission denied writing config'));
            return {};
        };
        const mErr = createMockVscode({
            warnChoice: 'Copy Command',
            onShow: (qp) => {
                // Move active highlight to claude-add, wait for xcrun probe to update items, verify activeItems preserved, then accept
                const targetItem = qp.items.find((i) => i.id === 'claude-add');
                qp.activeItems = [targetItem];
                setTimeout(() => qp._selectById('claude-add'), 25);
            }
        });
        await showConnectAgentPicker({
            projectRoot,
            launcherShimReady: Promise.resolve(launcher),
            isTrusted: () => true,
            log: () => {},
            execFileImpl: failExec,
            homedir: missingCursorHome,
            vscodeApi: mErr.api
        });
        const xcodeUpdated = mErr.getQuickPick().items.find((i) => i.id === 'xcode-mcp');
        report(
            xcodeUpdated?.description === 'Enabled & running'
                && mErr.getQuickPick().activeItems[0]?.id === 'claude-add'
                && mErr.warnings.some((w) => w.buttons.includes('Copy Command'))
                && mErr.clipboard.length === 1 && mErr.clipboard[0].includes('claude mcp add --scope local'),
            'async xcrun update preserves activeItems and CLI error offers working Copy Command fallback'
        );

        // 5l. Zero files written to workspace repo across all Connect Agent flows
        const repoAfter = listTree(projectRoot);
        report(
            JSON.stringify(repoBefore) === JSON.stringify(repoAfter),
            'writes zero files into the workspace repository across all Connect Agent actions',
            `${repoBefore.length} -> ${repoAfter.length}`
        );
    } finally {
        if (prevClaudeEnv === undefined) { delete process.env.VSXCODE_CLAUDE_PATH; } else { process.env.VSXCODE_CLAUDE_PATH = prevClaudeEnv; }
        if (prevCodexEnv === undefined) { delete process.env.VSXCODE_CODEX_PATH; } else { process.env.VSXCODE_CODEX_PATH = prevCodexEnv; }
    }
}

async function main() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-connect-agent-'));
    try {
        checkManifest();
        await checkConnectAgentCommands(tmpRoot);
        await checkCursorMcp(tmpRoot);
        checkExtensionActivation(tmpRoot);
        await checkConnectAgentPicker(tmpRoot);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    if (failures > 0) {
        console.log(`\n${failures} connect-agent check failure(s).`);
        process.exit(1);
    }
    console.log('\nConnect agent check OK.');
}
