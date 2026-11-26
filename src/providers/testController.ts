import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as cp from 'child_process';
import { promisify } from 'util';
import type { BuildTaskConfig } from '../types/interfaces';
import { parseNativeTargets, isTestTarget } from '../parsers/targets';
import { determineTargetPath } from '../utils/path';
import { resolveProjectFile } from '../utils/projectFile';
import { devBundleIdOverrideArgs } from '../utils/bundleId';
import { derivedDataBasePath, derivedDataShellPathForScheme, getDestinationType, xcodebuildDestinationFlags } from '../utils/destination';
import { listSimulatorAppProcesses, waitForNewSimulatorAppProcess } from '../utils/simulator';
import { currentXcodeToolchain, resultStreamMeasured, revealSimulator, revealSimulatorCommand } from '../utils/xcodeToolchain';
import type { UserActivity } from '../utils/userActivity';
import { consoleTestId, countTree, DiscoveryQueue, scanTestFiles, testTreeFromSourceKit } from '../utils/testTree';
import type { LanguageTests, TestNode } from '../utils/testTree';
import { ResultStreamReader, RunResults } from '../utils/testResultStream';
import type { RunDecision, RunMessage } from '../utils/testResultStream';

const execFile = promisify(cp.execFile);
const DERIVED_DATA_BASE = derivedDataBasePath();

interface TestTargetInfo {
    name: string;
    absolutePath: string;
}

/** Where the in-memory mode's tests come from: SourceKit-LSP, through VSXcode's own client. */
export interface LanguageTestsSource {
    /** Resolves once the window's language mode is decided. */
    settled: Promise<void>;
    /** Whether SourceKit-LSP is the source now (the in-memory mode). */
    active(): boolean;
    /** Its answer; `'stopped'` when a restart cut the request; undefined when no server answers. */
    tests(): Promise<LanguageTests | 'stopped' | undefined>;
}

interface FailureDetail {
    message: string;
    filePath: string;
    line: number;
}

/** A run's result stream: the file xcodebuild writes it to, the flags that ask for it, and its removal afterwards. */
interface ResultStreamFile {
    file: string;
    flags: string;
    dispose(): void;
}

/** How often a run reads on in its result stream. */
const STREAM_READ_MS = 250;
let resultBundles = 0;

interface XccovFunction {
    name: string;
    lineNumber: number;
    executionCount: number;
}

interface XccovFile {
    path: string;
    coveredLines: number;
    executableLines: number;
    functions?: XccovFunction[];
}

interface XccovReport {
    targets: Array<{
        name: string;
        files: XccovFile[];
    }>;
}

export class XCTestController implements vscode.Disposable {
    private controller: vscode.TestController;
    /** The test targets and their folders: the scan reads them, and coverage leaves their files out. */
    private testTargets: TestTargetInfo[] = [];
    private coverageReport: XccovReport | undefined;
    private coverageResultPath: string | undefined;
    private activeSpawns = 0;
    private source: LanguageTestsSource | undefined;
    private readonly queue = new DiscoveryQueue(() => this.discover(), () => this.source?.active() ?? false);
    /** Whether the tree has come from SourceKit-LSP in this window: an answer that fails then leaves it as it is. */
    private fromSourceKit = false;
    /** Every item of the tree by id, which is xcodebuild's identifier. */
    private index = new Map<string, vscode.TestItem>();
    /** The test targets of each module, for the module an XCTest console line names; the scan takes the module for the target. */
    private targetsOfModule = new Map<string, string[]>();

    /** True while a test build/run child process is alive. */
    get isBusy(): boolean {
        return this.activeSpawns > 0;
    }

    constructor(
        private workspaceState: vscode.Memento,
        private rootPath: string,
        private userActivity?: UserActivity,
        private log: (message: string) => void = () => undefined
    ) {
        this.controller = vscode.tests.createTestController('vsxcode-xctest', 'Xcode Tests');

        this.controller.createRunProfile(
            'Run',
            vscode.TestRunProfileKind.Run,
            (request, token) => this.asRun(() => this.runHandler(request, token)),
            true
        );

        this.controller.createRunProfile(
            'Debug',
            vscode.TestRunProfileKind.Debug,
            (request, token) => this.asRun(() => this.debugHandler(request, token)),
            true
        );

        const coverageProfile = this.controller.createRunProfile(
            'Run with Coverage',
            vscode.TestRunProfileKind.Coverage,
            (request, token) => this.asRun(() => this.runHandler(request, token, { coverage: true })),
            true
        );
        coverageProfile.loadDetailedCoverage = (_run, fileCoverage, _token) => {
            return this.getDetailedCoverage(fileCoverage);
        };

        // VS Code asks for the root when the Testing view shows it (and for its chat tool), never for an editor's decorations.
        this.controller.resolveHandler = async (item) => {
            if (!item) {
                await this.queue.ask(true);
            }
        };

        this.controller.refreshHandler = async () => {
            await this.queue.ask(true);
        };

    }

    /** The in-memory mode's source, set once at activation; without one the scan answers. */
    setLanguageTests(source: LanguageTestsSource): void {
        this.source = source;
    }

    /**
     * Discovers again on a change: a project file, the language mode, SourceKit-LSP's list of tests. While SourceKit-LSP
     * answers, nothing happens until the tree has been asked for in this window.
     */
    refresh(): void {
        const settled = this.source?.settled ?? Promise.resolve();
        void settled.then(() => this.queue.ask(false));
    }

    dispose(): void {
        this.controller.dispose();
    }

    // ── Test discovery ───────────────────────────────────────────

    /**
     * One discovery: SourceKit-LSP's answer in the in-memory mode, else the scan of the test targets' folders. Nothing
     * without a selection; an answer that lands after a test run began is left for the discovery after it.
     */
    private async discover(): Promise<void> {
        const config = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) { return; }
        // Read on both paths: coverage leaves these folders' files out.
        this.testTargets = this.loadTestTargets(config);

        let answer = this.source ? await this.source.tests() : undefined;
        if (answer === 'stopped') {
            // A restart cut the request: the source answers from the server that comes next.
            answer = this.source ? await this.source.tests() : undefined;
        }
        let nodes: TestNode[];
        let from: string;
        let leftOut = 0;
        const targetsOfModule = new Map<string, string[]>();
        if (answer !== undefined && answer !== 'stopped') {
            const tree = testTreeFromSourceKit(answer.items, answer.targets, { swiftTesting: this.readsResultStream() });
            nodes = tree.nodes;
            leftOut = tree.leftOut;
            from = 'from SourceKit-LSP';
            for (const target of answer.targets) {
                targetsOfModule.set(target.moduleName, [...(targetsOfModule.get(target.moduleName) ?? []), target.name]);
            }
        } else if (this.fromSourceKit && this.source?.active()) {
            // The server is gone for a moment (the library restarts one that crashed); its next refresh brings the tree.
            return;
        } else {
            nodes = this.testTargets.map((target) => scanTestFiles(target.name, target.absolutePath));
            from = "from a scan of the targets' folders";
        }
        if (!this.queue.mayApply()) {
            return;
        }
        this.fromSourceKit = from === 'from SourceKit-LSP';
        this.targetsOfModule = targetsOfModule;
        this.apply(nodes);
        const counts = countTree(nodes);
        this.log(`[tests] the Testing view lists ${counts.tests} test(s) in ${counts.classes} class(es) of ${counts.targets} target(s), ${from}`
            + (leftOut > 0 ? `; ${leftOut} item(s) of no test target's module left out` : ''));
    }

    /** Whether the selected Xcode's result stream is read, and with it Swift Testing listed: Xcode 27.2 or later (measured). */
    private readsResultStream(): boolean {
        return resultStreamMeasured(currentXcodeToolchain());
    }

    /**
     * A run's result stream, on a simulator or the Mac only (measured). xcodebuild refuses a stream file that doesn't exist
     * and a stream without a bundle, so the file is made first and a bundle named unless the run names one (coverage).
     */
    private resultStreamFor(config: BuildTaskConfig, run: vscode.TestRun, bundleNamed: boolean): ResultStreamFile | undefined {
        if (!this.readsResultStream()) {
            return undefined;
        }
        if (getDestinationType(config) === 'device') {
            run.appendOutput('VSXcode reads no result stream for a run on a physical device: Swift Testing results are not shown.\r\n');
            this.log('[tests] a run on a physical device reads no result stream: Swift Testing results are not shown');
            return undefined;
        }
        let folder: string;
        try {
            folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-test-run-'));
            fs.writeFileSync(path.join(folder, 'results.stream'), '');
        } catch (error) {
            this.log(`[tests] no result stream for this run: ${(error as Error).message}`);
            return undefined;
        }
        const file = path.join(folder, 'results.stream');
        const now = new Date();
        const two = (value: number): string => String(value).padStart(2, '0');
        resultBundles += 1;
        const stamp = `${now.getFullYear()}.${two(now.getMonth() + 1)}.${two(now.getDate())}_${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}-${String(now.getMilliseconds()).padStart(3, '0')}-${resultBundles}`;
        const bundle = `${derivedDataShellPathForScheme(config.schemeName)}/Logs/Test/Test-${config.schemeName}-${stamp}.xcresult`;
        return {
            file,
            flags: `${bundleNamed ? '' : `-resultBundlePath "${bundle}" `}-resultStreamPath "${file}"`,
            dispose: () => fs.rmSync(folder, { recursive: true, force: true })
        };
    }

    /** Applies a run's decisions: the items it creates, the states it sets, the messages it adds, the output it writes. */
    private applyDecisions(run: vscode.TestRun, decisions: readonly RunDecision[]): void {
        const messageOf = (message: RunMessage): vscode.TestMessage => {
            const testMessage = new vscode.TestMessage(message.text);
            if (message.file !== undefined && message.line !== undefined) {
                testMessage.location = new vscode.Location(vscode.Uri.file(message.file), new vscode.Position(message.line, 0));
            }
            return testMessage;
        };
        for (const decision of decisions) {
            if (decision.kind === 'create') {
                const item = this.controller.createTestItem(decision.id, decision.label);
                const parent = decision.parent === undefined ? undefined : this.index.get(decision.parent);
                (parent ? parent.children : this.controller.items).add(item);
                this.index.set(decision.id, item);
                continue;
            }
            if (decision.kind === 'output') {
                run.appendOutput(`${decision.text.replace(/\r?\n/g, '\r\n')}\r\n`);
                continue;
            }
            const item = this.index.get(decision.id);
            if (!item) {
                continue;
            }
            if (decision.kind === 'started') {
                run.started(item);
            } else if (decision.kind === 'passed') {
                run.passed(item, decision.durationMs);
            } else if (decision.kind === 'skipped') {
                run.skipped(item);
            } else {
                run.failed(item, decision.messages.map(messageOf), decision.durationMs);
            }
        }
    }

    /** Marks the run's leaves no source reported skipped, as before, and says how the run ended. */
    private settle(run: vscode.TestRun, results: RunResults, leafItems: readonly vscode.TestItem[]): void {
        const counts = results.counts();
        for (const item of leafItems) {
            if (!results.reported(item.id)) {
                run.skipped(item);
                counts.skipped += 1;
            }
        }
        this.log(`[tests] the run ended: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped`);
    }

    private apply(nodes: readonly TestNode[]): void {
        const index = new Map<string, vscode.TestItem>();
        const itemOf = (node: TestNode): vscode.TestItem => {
            const item = this.controller.createTestItem(node.id, node.label, node.file ? vscode.Uri.file(node.file) : undefined);
            if (node.range) {
                item.range = new vscode.Range(node.range.startLine, node.range.startCharacter, node.range.endLine, node.range.endCharacter);
            }
            item.children.replace(node.children.map(itemOf));
            index.set(node.id, item);
            return item;
        };
        this.controller.items.replace(nodes.map(itemOf));
        this.index = index;
    }

    // ── Test execution ───────────────────────────────────────────

    /** A run of the user's, from its start to its end: no discovery replaces the tree it holds meanwhile. */
    private async asRun(run: () => Promise<void>): Promise<void> {
        this.queue.runStarted();
        try {
            await this.asUserActivity(run);
        } finally {
            this.queue.runEnded();
        }
    }

    /** The whole run counts as one build of the user's: between its build and its test run no process of its own is alive. */
    private async asUserActivity(run: () => Promise<void>): Promise<void> {
        const bracket = this.userActivity?.begin();
        try {
            if (bracket?.ready) {
                await bracket.ready;
            }
            await run();
        } finally {
            bracket?.end();
        }
    }

    private async runHandler(
        request: vscode.TestRunRequest,
        token: vscode.CancellationToken,
        options?: { coverage?: boolean }
    ): Promise<void> {
        const config = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) {
            vscode.window.showErrorMessage('No build configuration. Configure via the VSXcode sidebar.');
            return;
        }

        const run = this.controller.createTestRun(request);
        const itemsToRun = request.include || this.getAllTopLevelItems();

        for (const item of itemsToRun) {
            this.enqueueAll(run, item);
        }

        const includeFilters = itemsToRun.map(item => item.id);
        const excludeFilters = request.exclude
            ? request.exclude.map(item => item.id)
            : [];

        const leafItems = this.collectLeafItems(itemsToRun);
        const stream = this.resultStreamFor(config, run, Boolean(options?.coverage));
        const commandLine = this.buildCommand(config, includeFilters, excludeFilters, options, stream);
        const results = await this.executeAndParse(run, commandLine, token, stream);

        this.settle(run, results, leafItems);

        if (options?.coverage) {
            await this.loadCoverageResults(run);
        }

        run.end();
    }

    private async debugHandler(
        request: vscode.TestRunRequest,
        token: vscode.CancellationToken
    ): Promise<void> {
        const config = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) {
            vscode.window.showErrorMessage('No build configuration. Configure via the VSXcode sidebar.');
            return;
        }

        const run = this.controller.createTestRun(request);
        const itemsToRun = request.include || this.getAllTopLevelItems();

        for (const item of itemsToRun) {
            this.enqueueAll(run, item);
        }

        const includeFilters = itemsToRun.map(item => item.id);
        const excludeFilters = request.exclude
            ? request.exclude.map(item => item.id)
            : [];

        // 1. Build for testing
        const buildCmd = this.buildXcodebuildBase(config);
        const filterArgs = this.buildFilterArgs(includeFilters, excludeFilters);
        const buildForTestingCmd = `${buildCmd} build-for-testing ${filterArgs} 2>&1`;

        run.appendOutput('Building for testing...\r\n');
        this.activeSpawns++;
        const buildExitCode = await new Promise<number>((resolve) => {
            let settled = false;
            const settle = (code: number) => {
                if (settled) { return; }
                settled = true;
                this.activeSpawns--;
                resolve(code);
            };
            const proc = cp.spawn('/bin/zsh', ['-c', buildForTestingCmd], {
                cwd: this.rootPath,
                env: process.env,
            });
            proc.stdout?.on('data', (data: Buffer) => {
                run.appendOutput(data.toString().replace(/\r?\n/g, '\r\n'));
            });
            proc.stderr?.on('data', (data: Buffer) => {
                run.appendOutput(data.toString().replace(/\r?\n/g, '\r\n'));
            });
            proc.on('close', (code) => settle(code ?? 1));
            proc.on('error', () => settle(1));
            const buildCancel = token.onCancellationRequested(() => {
                try { proc.kill('SIGTERM'); } catch { /* already exited */ }
            });
            proc.on('close', () => buildCancel.dispose());
        });

        if (buildExitCode !== 0 || token.isCancellationRequested) {
            run.appendOutput('\r\nBuild for testing failed.\r\n');
            const leafItems = this.collectLeafItems(itemsToRun);
            for (const item of leafItems) {
                run.errored(item, new vscode.TestMessage('Build for testing failed'));
            }
            run.end();
            return;
        }

        // 2. Boot simulator
        if (getDestinationType(config) === 'simulator') {
            const udid = config.simulatorUdid || config.simulatorDevice;
            try {
                await execFile('xcrun', ['simctl', 'boot', udid]).catch(() => {});
                await revealSimulator(udid);
            } catch { /* already booted, or no simulator app to show */ }
        }

        // 3. Start test-without-building AND attach debugger simultaneously
        const folder = vscode.workspace.workspaceFolders?.[0];

        // Attach by pid, scoped to the target device: a simulator app is an ordinary
        // host process, so `--name` would match the same app on another booted simulator.
        // Nothing suspends the test host (xcodebuild owns the launch), so poll for the
        // new pid and rely on XCTest init idling long enough for the attach to land.
        const attachAbort = new AbortController();
        let attachDone: Promise<void> | undefined;
        // Capture the session this run's attach starts, so the post-test stop can
        // reap exactly that session — stopDebugging() with no argument stops ALL
        // sessions, and a run whose attach never happened must not tear down
        // unrelated debugging.
        const testSessionName = `Debug Tests (${config.productName})`;
        let testSession: vscode.DebugSession | undefined;
        const sessionCapture = vscode.debug.onDidStartDebugSession((session) => {
            if (!testSession && session.name === testSessionName) {
                testSession = session;
            }
        });
        if (folder && getDestinationType(config) === 'simulator') {
            const udid = config.simulatorUdid || config.simulatorDevice;
            const query = { udid, productName: config.productName };
            const preLaunchPids = new Set(
                (await listSimulatorAppProcesses(query)).map((p) => p.pid)
            );
            attachDone = (async () => {
                // xcodebuild may stage for minutes before launching the host; the abort ends the poll as soon as tests finish.
                const proc = await waitForNewSimulatorAppProcess(query, preLaunchPids, {
                    timeoutMs: 600000,
                    signal: attachAbort.signal,
                });
                if (!proc || token.isCancellationRequested) { return; }
                const debugConfig: vscode.DebugConfiguration = {
                    type: 'lldb-dap',
                    request: 'attach',
                    name: testSessionName,
                    stopOnEntry: false,
                    attachCommands: [
                        `process attach --pid ${proc.pid}`,
                    ]
                };
                try {
                    await vscode.debug.startDebugging(folder, debugConfig);
                } catch { /* surfaced by VS Code; tests keep running undebugged */ }
            })();
        } else if (folder && getDestinationType(config) !== 'mac') {
            // A host-side ps poll cannot see on-device processes, so devices keep the name+waitfor attach.
            const debugConfig: vscode.DebugConfiguration = {
                type: 'lldb-dap',
                request: 'attach',
                name: testSessionName,
                stopOnEntry: false,
                attachCommands: [
                    `process attach --name ${config.productName} --waitfor --include-existing`,
                ]
            };
            vscode.debug.startDebugging(folder, debugConfig);
        }

        // Run test-without-building (this launches the app, the attach catches it). The stream's file is made only now,
        // so nothing awaited before the run can leave it behind.
        const leafItems = this.collectLeafItems(itemsToRun);
        const stream = this.resultStreamFor(config, run, false);
        const testCmd = `${buildCmd}${stream ? ` ${stream.flags}` : ''} test-without-building ${filterArgs} 2>&1`;
        const results = await this.executeAndParse(run, testCmd, token, stream);

        // Let an in-flight attach settle so the stop below sees a registered session.
        attachAbort.abort();
        if (attachDone) { await attachDone; }
        sessionCapture.dispose();

        this.settle(run, results, leafItems);

        // Stop exactly the session this run started, if any. mac runs (and runs
        // whose attach never happened) capture nothing and stop nothing.
        if (testSession) {
            vscode.debug.stopDebugging(testSession);
        }

        run.end();
    }

    private buildXcodebuildBase(config: BuildTaskConfig): string {
        const derivedData = derivedDataShellPathForScheme(config.schemeName);
        return [
            'xcodebuild',
            `-project "${config.projectFile}"`,
            `-scheme "${config.schemeName}"`,
            '-configuration Debug',
            ...xcodebuildDestinationFlags(config),
            `-derivedDataPath "${derivedData}"`,
            // A test run installs the same host app, so it must resolve to the same bundle id a build does.
            ...devBundleIdOverrideArgs(config),
        ].join(' ');
    }

    private buildFilterArgs(include: string[], exclude: string[]): string {
        const parts: string[] = [];
        for (const filter of include) {
            parts.push(`-only-testing:"${filter}"`);
        }
        for (const filter of exclude) {
            parts.push(`-skip-testing:"${filter}"`);
        }
        return parts.join(' ');
    }

    private buildCommand(
        config: BuildTaskConfig,
        include: string[],
        exclude: string[],
        options?: { coverage?: boolean },
        stream?: ResultStreamFile
    ): string {
        const base = this.buildXcodebuildBase(config);
        const filters = this.buildFilterArgs(include, exclude);
        let coverageArgs = '';
        if (options?.coverage) {
            const resultPath = path.join(DERIVED_DATA_BASE, config.schemeName, 'coverage.xcresult');
            this.coverageResultPath = resultPath;
            coverageArgs = ` -enableCodeCoverage YES -resultBundlePath "${resultPath}"`;
        }
        let command = `${base}${coverageArgs}${stream ? ` ${stream.flags}` : ''} test ${filters} 2>&1`;
        if (getDestinationType(config) === 'simulator') {
            const udid = config.simulatorUdid || config.simulatorDevice;
            command = `xcrun simctl boot "${udid}" 2>/dev/null || true; ${revealSimulatorCommand(udid, currentXcodeToolchain())}; ${command}`;
        }
        if (options?.coverage && this.coverageResultPath) {
            command = `rm -rf "${this.coverageResultPath}"; ${command}`;
        }
        return command;
    }

    private executeAndParse(
        run: vscode.TestRun,
        commandLine: string,
        token: vscode.CancellationToken,
        stream?: ResultStreamFile
    ): Promise<RunResults> {
        this.activeSpawns++;
        const results = new RunResults(this.index.keys());
        // The stream is read on from where the last read ended while the run goes, and once more when it has ended.
        const reader = new ResultStreamReader();
        let offset = 0;
        const readStream = (): void => {
            if (!stream) { return; }
            let handle: number | undefined;
            try {
                handle = fs.openSync(stream.file, 'r');
                const chunk = Buffer.alloc(64 * 1024);
                for (;;) {
                    const read = fs.readSync(handle, chunk, 0, chunk.length, offset);
                    if (read <= 0) { break; }
                    offset += read;
                    for (const event of reader.push(chunk.subarray(0, read))) {
                        this.applyDecisions(run, results.stream(event));
                    }
                }
            } catch {
                // Not there, or gone: the next read tries again.
            } finally {
                if (handle !== undefined) { fs.closeSync(handle); }
            }
        };
        const streamTimer = stream ? setInterval(readStream, STREAM_READ_MS) : undefined;
        return new Promise<RunResults>((resolve) => {
            const proc = cp.spawn('/bin/zsh', ['-c', commandLine], {
                cwd: this.rootPath,
                env: process.env,
            });

            const cancelListener = token.onCancellationRequested(() => {
                try { proc.kill('SIGTERM'); } catch { /* already exited */ }
            });

            const failureDetails = new Map<string, FailureDetail[]>();
            let currentTestItem: vscode.TestItem | undefined;
            let buffer = '';

            const handleData = (data: Buffer) => {
                buffer += data.toString();
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    currentTestItem = this.parseLine(run, line, failureDetails, results, currentTestItem);
                }
            };

            proc.stdout?.on('data', handleData);
            proc.stderr?.on('data', handleData);

            let finished = false;
            const done = () => {
                if (finished) { return; }
                finished = true;
                this.activeSpawns--;
                cancelListener.dispose();
                if (buffer.length > 0) {
                    this.parseLine(run, buffer, failureDetails, results, currentTestItem);
                }
                if (streamTimer) { clearInterval(streamTimer); }
                readStream();
                this.applyDecisions(run, results.end());
                stream?.dispose();
                resolve(results);
            };

            proc.on('close', done);
            proc.on('error', done);
        });
    }

    // ── Output parsing ───────────────────────────────────────────

    private parseLine(
        run: vscode.TestRun,
        line: string,
        failureDetails: Map<string, FailureDetail[]>,
        results: RunResults,
        currentTestItem: vscode.TestItem | undefined
    ): vscode.TestItem | undefined {
        // xcodebuild uses Objective-C runtime names: -[ModuleName.ClassName methodName]
        // The module prefix (e.g. "MyAppTests.MyAppTests") must be handled by findTestItem.
        const output = line + '\r\n';

        // Test Case '-[Module.Class method]' started.
        const startMatch = /Test Case '-\[([\w.]+)\s+(\w+)\]' started\./.exec(line);
        if (startMatch) {
            const item = this.findTestItem(startMatch[1], startMatch[2]);
            if (item) {
                this.applyDecisions(run, results.consoleStarted(item.id));
                run.appendOutput(output, undefined, item);
                return item;
            }
            run.appendOutput(output);
            return currentTestItem;
        }

        // Test Case '-[Module.Class method]' passed (X.XXX seconds).
        const passMatch = /Test Case '-\[([\w.]+)\s+(\w+)\]' passed \((\d+\.\d+) seconds\)/.exec(line);
        if (passMatch) {
            const item = this.findTestItem(passMatch[1], passMatch[2]);
            if (item) {
                run.appendOutput(output, undefined, item);
                this.applyDecisions(run, results.consoleSettled(item.id, 'passed', parseFloat(passMatch[3]) * 1000, []));
            } else {
                run.appendOutput(output);
            }
            return undefined;
        }

        // Test Case '-[Module.Class method]' skipped (X.XXX seconds), for an XCTSkip.
        const skipMatch = /Test Case '-\[([\w.]+)\s+(\w+)\]' skipped \((\d+\.\d+) seconds\)/.exec(line);
        if (skipMatch) {
            const item = this.findTestItem(skipMatch[1], skipMatch[2]);
            if (item) {
                run.appendOutput(output, undefined, item);
                this.applyDecisions(run, results.consoleSettled(item.id, 'skipped', parseFloat(skipMatch[3]) * 1000, []));
            } else {
                run.appendOutput(output);
            }
            return undefined;
        }

        // Test Case '-[Module.Class method]' failed (X.XXX seconds).
        const failMatch = /Test Case '-\[([\w.]+)\s+(\w+)\]' failed \((\d+\.\d+) seconds\)/.exec(line);
        if (failMatch) {
            const item = this.findTestItem(failMatch[1], failMatch[2]);
            if (item) {
                run.appendOutput(output, undefined, item);
                const key = `${failMatch[1]}/${failMatch[2]}`;
                const details = failureDetails.get(key);
                const duration = parseFloat(failMatch[3]) * 1000;
                // The console's lines are 1-based; a message's line is 0-based, as VS Code counts.
                const messages: RunMessage[] = details && details.length > 0
                    ? details.map((d) => ({ text: d.message, file: d.filePath, line: d.line - 1 }))
                    : [{ text: 'Test failed' }];
                this.applyDecisions(run, results.consoleSettled(item.id, 'failed', duration, messages));
            } else {
                run.appendOutput(output);
            }
            return undefined;
        }

        // Assertion failure: /path/file.swift:42: error: -[Module.Class method] : message
        const assertMatch = /^(.+):(\d+): error: -\[([\w.]+)\s+(\w+)\]\s*:\s*(.+)$/.exec(line);
        if (assertMatch) {
            const key = `${assertMatch[3]}/${assertMatch[4]}`;
            if (!failureDetails.has(key)) {
                failureDetails.set(key, []);
            }
            failureDetails.get(key)!.push({
                message: assertMatch[5].trim(),
                filePath: assertMatch[1],
                line: parseInt(assertMatch[2], 10),
            });
        }

        // Non-test output: associate with currently running test (if any)
        run.appendOutput(output, undefined, currentTestItem);
        return currentTestItem;
    }

    // ── Helpers ──────────────────────────────────────────────────

    private findTestItem(qualifiedClassName: string, methodName: string): vscode.TestItem | undefined {
        // xcodebuild names the class with its module, "ModuleName.ClassName"; the module's test targets hold the item.
        const targets: string[] = [];
        for (const [, target] of this.controller.items) {
            targets.push(target.id);
        }
        const id = consoleTestId(qualifiedClassName, methodName,
            (module) => this.targetsOfModule.get(module) ?? [module], targets, (candidate) => this.index.has(candidate));
        return id === undefined ? undefined : this.index.get(id);
    }

    /** What Run All runs: every class the view lists, one `-only-testing` each. */
    private getAllTopLevelItems(): vscode.TestItem[] {
        const items: vscode.TestItem[] = [];
        for (const [, target] of this.controller.items) {
            for (const [, testClass] of target.children) {
                items.push(testClass);
            }
        }
        return items;
    }

    private collectLeafItems(items: readonly vscode.TestItem[]): vscode.TestItem[] {
        const leaves: vscode.TestItem[] = [];
        const walk = (item: vscode.TestItem) => {
            if (item.children.size === 0) {
                leaves.push(item);
            }
            for (const [, child] of item.children) {
                walk(child);
            }
        };
        for (const item of items) { walk(item); }
        return leaves;
    }

    private enqueueAll(run: vscode.TestRun, item: vscode.TestItem): void {
        if (item.children.size === 0) {
            run.enqueued(item);
        }
        for (const [, child] of item.children) {
            this.enqueueAll(run, child);
        }
    }

    // ── Coverage ─────────────────────────────────────────────────

    private async loadCoverageResults(run: vscode.TestRun): Promise<void> {
        if (!this.coverageResultPath) { return; }
        try {
            const { stdout } = await execFile('xcrun', [
                'xccov', 'view', '--report', '--json', this.coverageResultPath
            ]);
            this.coverageReport = JSON.parse(stdout) as XccovReport;

            for (const target of this.coverageReport.targets) {
                for (const file of target.files) {
                    if (file.executableLines === 0) { continue; }
                    // Exclude test target files — their coverage is always ~100% and just noise
                    const isTestFile = this.testTargets.some(t =>
                        file.path.startsWith(t.absolutePath + path.sep)
                    );
                    if (isTestFile) { continue; }
                    run.addCoverage(new vscode.FileCoverage(
                        vscode.Uri.file(file.path),
                        new vscode.TestCoverageCount(file.coveredLines, file.executableLines)
                    ));
                }
            }
        } catch {
            this.coverageReport = undefined;
        }
    }

    private async getDetailedCoverage(fileCoverage: vscode.FileCoverage): Promise<vscode.FileCoverageDetail[]> {
        const details: vscode.FileCoverageDetail[] = [];
        const filePath = fileCoverage.uri.fsPath;

        // Line-level coverage from xccov --archive --file --json
        // Returns: { "/path/to/file.swift": [{ line, isExecutable, executionCount? }, ...] }
        try {
            if (!this.coverageResultPath) { return details; }
            const { stdout } = await execFile('xcrun', [
                'xccov', 'view', '--archive', '--file', filePath, '--json', this.coverageResultPath
            ]);
            const data = JSON.parse(stdout) as Record<string, Array<{
                line: number;
                isExecutable: boolean;
                executionCount?: number;
            }>>;
            const lines = Object.values(data)[0];
            if (lines) {
                for (const entry of lines) {
                    if (entry.isExecutable) {
                        details.push(new vscode.StatementCoverage(
                            entry.executionCount ?? 0,
                            new vscode.Position(entry.line - 1, 0)
                        ));
                    }
                }
            }
        } catch { /* line-level data unavailable */ }

        // Function-level coverage from cached report
        if (this.coverageReport) {
            for (const target of this.coverageReport.targets) {
                const file = target.files.find(f => f.path === filePath);
                if (!file?.functions) { continue; }
                for (const func of file.functions) {
                    details.push(new vscode.DeclarationCoverage(
                        func.name,
                        func.executionCount,
                        new vscode.Position(func.lineNumber - 1, 0)
                    ));
                }
                break;
            }
        }

        return details;
    }

    private loadTestTargets(config: BuildTaskConfig): TestTargetInfo[] {
        try {
            const resolution = resolveProjectFile(path.join(this.rootPath, config.projectFile));
            if ('error' in resolution) { return []; }
            const pbxContents = fs.readFileSync(resolution.path, 'utf8');
            const nativeTargets = parseNativeTargets(pbxContents);
            return nativeTargets
                .filter(t => isTestTarget(t.productType))
                .map(t => ({
                    name: t.name,
                    absolutePath: path.join(
                        this.rootPath,
                        determineTargetPath(this.rootPath, t.name, true, t.productName)
                    )
                }));
        } catch {
            return [];
        }
    }
}
