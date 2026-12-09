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
import { DEFAULT_BUILD_CONFIGURATION, derivedDataPathForScheme, derivedDataWorkspacePath, getDestinationType, testResultBundlePath } from '../utils/destination';
import { writeWorkspaceMarker } from '../utils/coreDataCodegen';
import { lldbQuoted, testingViewCommandLine } from '../generators/buildTasks';
import { listSimulatorAppProcesses, waitForNewSimulatorAppProcess } from '../utils/simulator';
import { currentXcodeToolchain, resultStreamMeasured, revealSimulator } from '../utils/xcodeToolchain';
import { formatXcodeVersion, readBuildResultBundle, removeTransientResultBundle, runDestinationFromConfig, startRun, tryCreateTransientResultBundlePath } from '../utils/runRecords';
import type { TestRunRecord } from '../utils/runRecords';
import type { UserActivity } from '../utils/userActivity';
import { consoleTestId, countTree, DiscoveryQueue, scanTestFiles, testTreeFromSourceKit } from '../utils/testTree';
import type { LanguageTests, TestNode } from '../utils/testTree';
import { ResultStreamReader, RunResults } from '../utils/testResultStream';
import type { RunDecision, RunMessage } from '../utils/testResultStream';
import { toolError } from '../agent/tools';
import type { TestListResult, TestRunToolResult } from '../agent/tools';
import type { AgentTestRunRequest } from '../agent/windowBridge';

const execFile = promisify(cp.execFile);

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


/** A run's result stream: the file xcodebuild writes it to, the bundle named for it (none when Coverage names its own), and its removal afterwards. */
interface ResultStreamFile {
    file: string;
    bundle?: string;
    dispose(): void;
}

/** How often a run reads on in its result stream. */
const STREAM_READ_MS = 250;
let resultBundles = 0;

function killProcessGroup(proc: cp.ChildProcess, signal: NodeJS.Signals): void {
    if (proc.pid !== undefined) {
        try {
            process.kill(-proc.pid, signal);
            return;
        } catch {
            // Process group already gone or not a group leader; fall back to direct child kill.
        }
    }
    try { proc.kill(signal); } catch { /* already exited */ }
}

function killChildAndWait(proc: cp.ChildProcess | undefined, timeoutMs = 1500): Promise<void> {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
        return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
        let done = false;
        let killTimer: NodeJS.Timeout | undefined;
        const settle = (): void => {
            if (done) { return; }
            done = true;
            clearTimeout(timer);
            if (killTimer) { clearTimeout(killTimer); }
            resolve();
        };
        const timer = setTimeout(settle, timeoutMs);
        timer.unref();
        proc.once('close', settle);
        proc.once('error', settle);
        killProcessGroup(proc, 'SIGTERM');
        killTimer = setTimeout(() => {
            if (!done) {
                killProcessGroup(proc, 'SIGKILL');
            }
        }, 500);
        killTimer.unref();
    });
}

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
    private activeRuns = 0;
    private activeSpawns = 0;
    private disposed = false;
    private cancelEpoch = 0;
    private readonly activeRunCleanups = new Set<() => Promise<void>>();
    private source: LanguageTestsSource | undefined;
    private readonly queue = new DiscoveryQueue(() => this.discover(), () => this.source?.active() ?? false);
    /** Whether the tree has come from SourceKit-LSP in this window: an answer that fails then leaves it as it is. */
    private fromSourceKit = false;
    /** Every item of the tree by id, which is xcodebuild's identifier. */
    private index = new Map<string, vscode.TestItem>();
    private lastNodes: TestNode[] = [];
    private discoveredProjectFile: string | undefined;
    /** The test targets of each module, for the module an XCTest console line names; the scan takes the module for the target. */
    private targetsOfModule = new Map<string, string[]>();

    /** True while any test run or child process is active (including inter-phase setup). */
    get isBusy(): boolean {
        return this.activeRuns > 0 || this.activeSpawns > 0;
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
            (request, token) => this.asRun(token, (startEpoch) => this.runHandler(request, token, startEpoch)),
            true
        );

        this.controller.createRunProfile(
            'Debug',
            vscode.TestRunProfileKind.Debug,
            (request, token) => this.asRun(token, (startEpoch) => this.debugHandler(request, token, startEpoch)),
            true
        );

        const coverageProfile = this.controller.createRunProfile(
            'Run with Coverage',
            vscode.TestRunProfileKind.Coverage,
            (request, token) => this.asRun(token, (startEpoch) => this.runHandler(request, token, startEpoch, { coverage: true })),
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

    async cancelActiveRuns(): Promise<void> {
        this.cancelEpoch += 1;
        const cleanups = [...this.activeRunCleanups];
        this.activeRunCleanups.clear();
        await Promise.allSettled(cleanups.map((cleanup) => cleanup()));
    }

    dispose(): void {
        this.disposed = true;
        this.controller.dispose();
    }

    private async waitForDiscovery(entryEpoch: number, signal?: AbortSignal): Promise<boolean> {
        if (signal?.aborted || this.disposed || this.cancelEpoch !== entryEpoch) {
            return false;
        }
        await new Promise<void>((resolve) => {
            let settled = false;
            const discoveryCleanup = async (): Promise<void> => {
                done();
            };
            const done = (): void => {
                if (settled) { return; }
                settled = true;
                this.activeRunCleanups.delete(discoveryCleanup);
                signal?.removeEventListener('abort', done);
                resolve();
            };
            this.activeRunCleanups.add(discoveryCleanup);
            signal?.addEventListener('abort', done, { once: true });
            void this.queue.ask(true).catch(() => undefined).finally(done);
        });
        return !(signal?.aborted || this.disposed || this.cancelEpoch !== entryEpoch);
    }

    async listTests(signal?: AbortSignal): Promise<TestListResult> {
        const entryEpoch = this.cancelEpoch;
        if (signal?.aborted || this.disposed) {
            return toolError('CANCELLED', 'Test list request was cancelled');
        }
        const activeProject = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig')?.projectFile;
        if (this.lastNodes.length === 0 || (activeProject !== undefined && this.discoveredProjectFile !== activeProject)) {
            const ready = await this.waitForDiscovery(entryEpoch, signal);
            if (!ready) {
                return toolError('CANCELLED', 'Test list request was cancelled');
            }
        }
        const counts = countTree(this.lastNodes);
        const warnings: string[] = [];
        if (counts.targets === 0) {
            warnings.push('No test targets were discovered for the active project.');
        }
        return {
            ok: true,
            source: this.fromSourceKit ? 'sourcekit-lsp' : 'scan',
            targets: this.lastNodes,
            counts,
            warnings
        };
    }

    async runTestsForAgent(request: AgentTestRunRequest, signal?: AbortSignal): Promise<TestRunToolResult> {
        const entryEpoch = this.cancelEpoch;
        if (signal?.aborted || this.disposed) {
            return toolError('CANCELLED', 'Test request was cancelled before starting');
        }

        // Trigger lazy discovery when unopened or stale after a project switch.
        const projectMatches = (): boolean => this.discoveredProjectFile === request.config.projectFile;
        if (this.testTargets.length === 0 || this.index.size === 0 || !projectMatches()) {
            const ready = await this.waitForDiscovery(entryEpoch, signal);
            if (!ready) {
                return toolError('CANCELLED', 'Test request was cancelled before starting');
            }
        }

        const effectiveTestTargets = projectMatches() && this.testTargets.length > 0
            ? this.testTargets
            : this.loadTestTargets(request.config);
        if (effectiveTestTargets.length === 0) {
            return toolError('NO_TEST_TARGETS', `No test targets found in ${request.config.projectFile}`);
        }

        const knownTargetNames = new Set(effectiveTestTargets.map((t) => t.name));
        for (const targetName of request.targets) {
            if (!knownTargetNames.has(targetName)) {
                return toolError(
                    'TARGET_NOT_FOUND',
                    `Test target "${targetName}" not found in ${request.config.projectFile}`
                );
            }
        }

        const includeFilters = [...request.targets, ...request.tests];
        const excludeFilters = [...request.exclude];
        const config = request.config;

        const cts = new vscode.CancellationTokenSource();
        const onSignalAbort = (): void => { cts.cancel(); };
        if (signal?.aborted) {
            cts.cancel();
        } else {
            signal?.addEventListener('abort', onSignalAbort, { once: true });
        }

        let finalRecord: TestRunRecord | undefined;
        try {
            await this.asRun(cts.token, async (startEpoch) => {
                let runCancelled = false;
                const isCancelled = (): boolean =>
                    cts.token.isCancellationRequested || runCancelled || this.disposed || this.cancelEpoch !== startEpoch;

                await this.markDerivedDataWorkspace();
                if (isCancelled()) {
                    return;
                }

                // Exclude unselected tests (and any stale items from a prior project) so settle() does not mark them skipped.
                const indexMatchesProject = projectMatches();
                const matchedIncludeItems: vscode.TestItem[] = [];
                if (indexMatchesProject && includeFilters.length > 0) {
                    for (const id of includeFilters) {
                        const item = this.index.get(id);
                        if (item) { matchedIncludeItems.push(item); }
                    }
                }
                const matchedExcludeItems: vscode.TestItem[] = [];
                if (indexMatchesProject) {
                    for (const id of excludeFilters) {
                        const item = this.index.get(id);
                        if (item) { matchedExcludeItems.push(item); }
                    }
                }

                const rawLeaves = !indexMatchesProject
                    ? []
                    : includeFilters.length > 0
                        ? this.collectLeafItems(matchedIncludeItems)
                        : this.collectLeafItems(this.getAllTopLevelItems());
                const seenLeafIds = new Set<string>();
                const leafItems = rawLeaves.filter((leaf) => {
                    if (seenLeafIds.has(leaf.id)) { return false; }
                    seenLeafIds.add(leaf.id);
                    return !excludeFilters.some((ex) => leaf.id === ex || leaf.id.startsWith(`${ex}/`));
                });

                const testRunRequest = new vscode.TestRunRequest(
                    includeFilters.length > 0 ? matchedIncludeItems : undefined,
                    matchedExcludeItems.length > 0 ? matchedExcludeItems : undefined
                );
                const run = this.controller.createTestRun(testRunRequest, 'Xcode Tests [Agent]');
                const toolchain = currentXcodeToolchain();
                const headlessToolchain = { ...toolchain, simulatorUI: null };
                const session = startRun({
                    kind: 'test',
                    workspacePath: this.rootPath,
                    projectFile: config.projectFile,
                    schemeName: config.schemeName,
                    targetName: config.targetName,
                    configuration: DEFAULT_BUILD_CONFIGURATION,
                    destination: runDestinationFromConfig(config),
                    devBundleId: config.devBundleId === true,
                    xcodeVersion: formatXcodeVersion(toolchain),
                    log: this.log,
                });

                let activeProc: cp.ChildProcess | undefined;
                let activeStream: ResultStreamFile | undefined;
                let stopStreamTimer: (() => void) | undefined;

                const cleanup = async (): Promise<void> => {
                    this.activeRunCleanups.delete(cleanup);
                    runCancelled = true;
                    cts.cancel();
                    stopStreamTimer?.();
                    stopStreamTimer = undefined;
                    await killChildAndWait(activeProc);
                    activeStream?.dispose();
                    activeStream = undefined;
                    const rec = await session.finish({
                        status: 'cancelled',
                        exitCode: 0,
                        passed: 0,
                        failed: 0,
                        skipped: 0,
                        failures: [],
                        tests: [],
                    });
                    finalRecord ??= rec as TestRunRecord;
                };
                this.activeRunCleanups.add(cleanup);

                try {
                    for (const leaf of leafItems) {
                        run.enqueued(leaf);
                    }
                    if (isCancelled()) {
                        return;
                    }
                    const stream = this.resultStreamFor(config, run, false);
                    activeStream = stream;
                    const fallbackBundle = stream?.bundle === undefined
                        ? this.nextTestResultBundlePath(config.schemeName)
                        : undefined;
                    const commandLine = testingViewCommandLine(config, this.rootPath, {
                        action: 'test',
                        include: includeFilters,
                        exclude: excludeFilters,
                        resultBundlePath: fallbackBundle,
                        resultStream: stream && { file: stream.file, bundle: stream.bundle },
                    }, headlessToolchain);

                    const resolveAgentConsoleId = (qualifiedClassName: string, methodName: string): string => {
                        if (indexMatchesProject) {
                            const indexed = this.findTestItem(qualifiedClassName, methodName)?.id;
                            if (indexed !== undefined) {
                                return indexed;
                            }
                        }
                        const dot = qualifiedClassName.indexOf('.');
                        const moduleName = dot > 0 ? qualifiedClassName.slice(0, dot) : undefined;
                        const className = dot > 0 ? qualifiedClassName.slice(dot + 1) : qualifiedClassName;
                        const mappedTargets = indexMatchesProject && moduleName ? this.targetsOfModule.get(moduleName) : undefined;
                        const targetName = (mappedTargets && mappedTargets.length > 0 ? mappedTargets[0] : undefined)
                            ?? (moduleName && knownTargetNames.has(moduleName) ? moduleName : undefined)
                            ?? effectiveTestTargets[0]?.name
                            ?? moduleName
                            ?? 'Tests';
                        return `${targetName}/${className}/${methodName}`;
                    };

                    const { results, exitCode } = await this.executeAndParse(
                        run,
                        commandLine,
                        cts.token,
                        isCancelled,
                        stream,
                        (chunk) => session.appendLog(chunk),
                        (proc) => { activeProc = proc; },
                        (stop) => { stopStreamTimer = stop; },
                        {
                            knownIds: indexMatchesProject ? this.index.keys() : [],
                            resolveConsoleId: resolveAgentConsoleId
                        }
                    );
                    activeStream = undefined;

                    const cancelled = isCancelled();
                    this.settle(run, results, leafItems, cancelled);

                    const summary = results.summary();
                    const includeBuildDiagnostics = !cancelled && exitCode !== 0 && summary.failed === 0;
                    let xcresult = undefined;
                    if (includeBuildDiagnostics) {
                        const bundle = stream?.bundle ?? fallbackBundle;
                        if (bundle) {
                            xcresult = await readBuildResultBundle(bundle, this.log);
                        }
                    }
                    const status = cancelled
                        ? 'cancelled'
                        : (exitCode === 0 && summary.failed === 0 ? 'passed' : 'failed');
                    finalRecord = (await session.finish({
                        status,
                        exitCode,
                        ...summary,
                        includeBuildDiagnostics,
                        ...(xcresult !== undefined ? { xcresult } : {}),
                    })) as TestRunRecord;
                } finally {
                    stopStreamTimer?.();
                    stopStreamTimer = undefined;
                    activeStream?.dispose();
                    activeStream = undefined;
                    this.activeRunCleanups.delete(cleanup);
                    const fallback = await session.finish({
                        status: isCancelled() ? 'cancelled' : 'failed',
                        exitCode: isCancelled() ? 0 : 1,
                        passed: 0,
                        failed: 0,
                        skipped: 0,
                        failures: [],
                        tests: [],
                    });
                    finalRecord ??= fallback as TestRunRecord;
                    run.end();
                }
            }, entryEpoch);
        } finally {
            signal?.removeEventListener('abort', onSignalAbort);
            cts.dispose();
        }

        if (!finalRecord) {
            return toolError('CANCELLED', 'Test request was cancelled before starting');
        }
        const status: 'passed' | 'failed' | 'cancelled' =
            finalRecord.status === 'running' ? 'cancelled' : finalRecord.status;
        return {
            ok: true,
            status,
            passed: finalRecord.test.passed,
            failed: finalRecord.test.failed,
            skipped: finalRecord.test.skipped,
            failures: finalRecord.test.failures,
            tests: finalRecord.test.tests,
            ...(finalRecord.test.buildErrors?.length ? { buildErrors: finalRecord.test.buildErrors } : {}),
            ...(finalRecord.test.buildWarnings?.length ? { buildWarnings: finalRecord.test.buildWarnings } : {}),
            durationMs: finalRecord.durationMs ?? 0,
            exitCode: finalRecord.exitCode ?? (status === 'passed' || status === 'cancelled' ? 0 : 1),
            recordPath: finalRecord.recordPath,
            logPath: finalRecord.logPath,
        };
    }

    // ── Test discovery ───────────────────────────────────────────

    /**
     * One discovery: SourceKit-LSP's answer in the in-memory mode, else the scan of the test targets' folders. Nothing
     * without a selection; an answer that lands after a test run began is left for the discovery after it.
     */
    private async discover(): Promise<void> {
        const config = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) { return; }
        const projectFile = config.projectFile;
        // Read on both paths: coverage leaves these folders' files out. Commit atomically with discoveredProjectFile after mayApply().
        const loadedTargets = this.loadTestTargets(config);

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
        } else if (this.fromSourceKit && this.source?.active() && this.discoveredProjectFile === projectFile) {
            // The server is gone for a moment (the library restarts one that crashed); its next refresh brings the tree.
            return;
        } else {
            nodes = loadedTargets.map((target) => scanTestFiles(target.name, target.absolutePath));
            from = "from a scan of the targets' folders";
        }
        if (!this.queue.mayApply()) {
            return;
        }
        this.testTargets = loadedTargets;
        this.fromSourceKit = from === 'from SourceKit-LSP';
        this.targetsOfModule = targetsOfModule;
        this.discoveredProjectFile = projectFile;
        this.lastNodes = nodes;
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
        return {
            file,
            bundle: bundleNamed ? undefined : this.nextTestResultBundlePath(config.schemeName),
            dispose: () => fs.rmSync(folder, { recursive: true, force: true })
        };
    }

    private nextTestResultBundlePath(schemeName: string): string {
        const now = new Date();
        const two = (value: number): string => String(value).padStart(2, '0');
        resultBundles += 1;
        const stamp = `${now.getFullYear()}.${two(now.getMonth() + 1)}.${two(now.getDate())}_${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}-${String(now.getMilliseconds()).padStart(3, '0')}-${resultBundles}`;
        return testResultBundlePath(this.rootPath, schemeName, stamp);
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

    /** Gives each test its final verdict (`RunResults.end`) and logs the run's counts. */
    private settle(run: vscode.TestRun, results: RunResults, leafItems: readonly vscode.TestItem[], cancelled: boolean): void {
        this.applyDecisions(run, results.end(leafItems.map((item) => item.id), cancelled));
        const counts = results.counts();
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
    private async asRun(
        token: vscode.CancellationToken,
        run: (startEpoch: number) => Promise<void>,
        expectedEpoch?: number
    ): Promise<void> {
        const startEpoch = expectedEpoch ?? this.cancelEpoch;
        if (token.isCancellationRequested || this.disposed || this.cancelEpoch !== startEpoch) {
            return;
        }
        this.activeRuns++;
        this.queue.runStarted();
        try {
            await this.asUserActivity(token, startEpoch, () => run(startEpoch));
        } finally {
            this.queue.runEnded();
            this.activeRuns--;
        }
    }

    /** The whole run counts as one build of the user's: between its build and its test run no process of its own is alive. */
    private async asUserActivity(token: vscode.CancellationToken, startEpoch: number, run: () => Promise<void>): Promise<void> {
        const bracket = this.userActivity?.begin();
        try {
            if (bracket?.ready) {
                await bracket.ready;
            }
            if (token.isCancellationRequested || this.disposed || this.cancelEpoch !== startEpoch) {
                return;
            }
            await run();
        } finally {
            bracket?.end();
        }
    }

    /** Writes `workspace.json` before xcodebuild creates a scheme folder under the workspace's DerivedData tree; non-fatal. */
    private async markDerivedDataWorkspace(): Promise<void> {
        await writeWorkspaceMarker(derivedDataWorkspacePath(this.rootPath), this.rootPath).catch((error) => {
            const message = (error as { message?: string }).message || String(error);
            this.log(`[derived-data] could not write workspace marker: ${message}`);
        });
    }

    private async runHandler(
        request: vscode.TestRunRequest,
        token: vscode.CancellationToken,
        startEpoch: number,
        options?: { coverage?: boolean }
    ): Promise<void> {
        const config = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) {
            vscode.window.showErrorMessage('No build configuration. Configure via the VSXcode sidebar.');
            return;
        }

        let runCancelled = false;
        const isCancelled = (): boolean => token.isCancellationRequested || runCancelled || this.disposed || this.cancelEpoch !== startEpoch;

        await this.markDerivedDataWorkspace();
        if (isCancelled()) {
            return;
        }
        const run = this.controller.createTestRun(request);
        const toolchain = currentXcodeToolchain();
        const session = startRun({
            kind: 'test',
            workspacePath: this.rootPath,
            projectFile: config.projectFile,
            schemeName: config.schemeName,
            targetName: config.targetName,
            configuration: DEFAULT_BUILD_CONFIGURATION,
            destination: runDestinationFromConfig(config),
            devBundleId: config.devBundleId === true,
            xcodeVersion: formatXcodeVersion(toolchain),
            log: this.log,
        });
        let activeProc: cp.ChildProcess | undefined;
        let activeStream: ResultStreamFile | undefined;
        let stopStreamTimer: (() => void) | undefined;
        const cleanup = async (): Promise<void> => {
            runCancelled = true;
            stopStreamTimer?.();
            stopStreamTimer = undefined;
            await killChildAndWait(activeProc);
            activeStream?.dispose();
            activeStream = undefined;
            await session.finish({
                status: 'cancelled',
                exitCode: 0,
                passed: 0,
                failed: 0,
                skipped: 0,
                failures: [],
                tests: [],
            });
        };
        this.activeRunCleanups.add(cleanup);
        try {
            const itemsToRun = request.include || this.getAllTopLevelItems();

            for (const item of itemsToRun) {
                this.enqueueAll(run, item);
            }

            const includeFilters = itemsToRun.map(item => item.id);
            const excludeFilters = request.exclude
                ? request.exclude.map(item => item.id)
                : [];

            const leafItems = this.collectLeafItems(itemsToRun);
            if (isCancelled()) {
                return;
            }
            const coverageBundle = options?.coverage ? path.join(derivedDataPathForScheme(this.rootPath, config.schemeName), 'coverage.xcresult') : undefined;
            if (coverageBundle !== undefined) {
                this.coverageResultPath = coverageBundle;
            }
            const stream = this.resultStreamFor(config, run, coverageBundle !== undefined);
            activeStream = stream;
            const fallbackBundle = coverageBundle === undefined && stream?.bundle === undefined
                ? this.nextTestResultBundlePath(config.schemeName)
                : undefined;
            const commandLine = testingViewCommandLine(config, this.rootPath, {
                action: 'test',
                include: includeFilters,
                exclude: excludeFilters,
                coverageBundle,
                resultBundlePath: fallbackBundle,
                resultStream: stream && { file: stream.file, bundle: stream.bundle },
            }, toolchain);
            const { results, exitCode } = await this.executeAndParse(
                run,
                commandLine,
                token,
                isCancelled,
                stream,
                (chunk) => session.appendLog(chunk),
                (proc) => { activeProc = proc; },
                (stop) => { stopStreamTimer = stop; }
            );
            activeStream = undefined;

            const cancelled = isCancelled();
            this.settle(run, results, leafItems, cancelled);

            const summary = results.summary();
            const includeBuildDiagnostics = !cancelled && exitCode !== 0 && summary.failed === 0;
            let xcresult = undefined;
            if (includeBuildDiagnostics) {
                const bundle = coverageBundle ?? stream?.bundle ?? fallbackBundle;
                if (bundle) {
                    xcresult = await readBuildResultBundle(bundle, this.log);
                }
            }
            const status = cancelled
                ? 'cancelled'
                : (exitCode === 0 && summary.failed === 0 ? 'passed' : 'failed');
            await session.finish({
                status,
                exitCode,
                ...summary,
                includeBuildDiagnostics,
                ...(xcresult !== undefined ? { xcresult } : {}),
            });

            if (options?.coverage && !isCancelled()) {
                await this.loadCoverageResults(run);
            }
        } finally {
            stopStreamTimer?.();
            stopStreamTimer = undefined;
            activeStream?.dispose();
            activeStream = undefined;
            this.activeRunCleanups.delete(cleanup);
            await session.finish({
                status: isCancelled() ? 'cancelled' : 'failed',
                exitCode: isCancelled() ? 0 : 1,
                passed: 0,
                failed: 0,
                skipped: 0,
                failures: [],
                tests: [],
            });
            run.end();
        }
    }

    private async debugHandler(
        request: vscode.TestRunRequest,
        token: vscode.CancellationToken,
        startEpoch: number
    ): Promise<void> {
        const config = this.workspaceState.get<BuildTaskConfig>('buildTaskConfig');
        if (!config) {
            vscode.window.showErrorMessage('No build configuration. Configure via the VSXcode sidebar.');
            return;
        }

        let runCancelled = false;
        const isCancelled = (): boolean => token.isCancellationRequested || runCancelled || this.disposed || this.cancelEpoch !== startEpoch;

        await this.markDerivedDataWorkspace();
        if (isCancelled()) {
            return;
        }
        const run = this.controller.createTestRun(request);
        const toolchain = currentXcodeToolchain();
        const session = startRun({
            kind: 'test',
            workspacePath: this.rootPath,
            projectFile: config.projectFile,
            schemeName: config.schemeName,
            targetName: config.targetName,
            configuration: DEFAULT_BUILD_CONFIGURATION,
            destination: runDestinationFromConfig(config),
            devBundleId: config.devBundleId === true,
            xcodeVersion: formatXcodeVersion(toolchain),
            log: this.log,
        });
        let buildBundlePath: string | undefined;
        let activeProc: cp.ChildProcess | undefined;
        let activeStream: ResultStreamFile | undefined;
        let stopStreamTimer: (() => void) | undefined;
        const attachAbort = new AbortController();
        let sessionCapture: vscode.Disposable | undefined;
        const cleanup = async (): Promise<void> => {
            runCancelled = true;
            attachAbort.abort();
            stopStreamTimer?.();
            stopStreamTimer = undefined;
            await killChildAndWait(activeProc);
            activeStream?.dispose();
            activeStream = undefined;
            const bundle = buildBundlePath;
            buildBundlePath = undefined;
            await session.finish({
                status: 'cancelled',
                exitCode: 0,
                passed: 0,
                failed: 0,
                skipped: 0,
                failures: [],
                tests: [],
                includeBuildDiagnostics: false,
                resultBundlePath: bundle,
            });
        };
        this.activeRunCleanups.add(cleanup);
        try {
            const itemsToRun = request.include || this.getAllTopLevelItems();

            for (const item of itemsToRun) {
                this.enqueueAll(run, item);
            }

            const includeFilters = itemsToRun.map(item => item.id);
            const excludeFilters = request.exclude
                ? request.exclude.map(item => item.id)
                : [];

            if (isCancelled()) {
                return;
            }

            // 1. Build for testing
            buildBundlePath = tryCreateTransientResultBundlePath(this.log);
            const buildForTestingCmd = testingViewCommandLine(config, this.rootPath, {
                action: 'build-for-testing',
                include: includeFilters,
                exclude: excludeFilters,
                resultBundlePath: buildBundlePath,
            }, toolchain);

            run.appendOutput('Building for testing...\r\n');
            const buildExitCode = await new Promise<number>((resolve) => {
                if (isCancelled()) {
                    resolve(0);
                    return;
                }
                this.activeSpawns++;
                let settled = false;
                let killTimer: NodeJS.Timeout | undefined;
                let buildCancel: vscode.Disposable | undefined;
                const settle = (code: number) => {
                    if (settled) { return; }
                    settled = true;
                    if (killTimer) { clearTimeout(killTimer); }
                    buildCancel?.dispose();
                    activeProc = undefined;
                    this.activeSpawns--;
                    resolve(code);
                };
                const proc = cp.spawn('/bin/zsh', ['-c', buildForTestingCmd], {
                    cwd: this.rootPath,
                    env: process.env,
                    detached: true,
                });
                activeProc = proc;
                proc.stdout?.on('data', (data: Buffer) => {
                    const raw = data.toString();
                    session.appendLog(raw);
                    run.appendOutput(raw.replace(/\r?\n/g, '\r\n'));
                });
                proc.stderr?.on('data', (data: Buffer) => {
                    const raw = data.toString();
                    session.appendLog(raw);
                    run.appendOutput(raw.replace(/\r?\n/g, '\r\n'));
                });
                proc.on('close', (code) => settle(code ?? 1));
                proc.on('error', () => settle(1));
                buildCancel = token.onCancellationRequested(() => {
                    killProcessGroup(proc, 'SIGTERM');
                    killTimer = setTimeout(() => {
                        if (!settled) { killProcessGroup(proc, 'SIGKILL'); }
                    }, 500);
                    killTimer.unref();
                });
            });

            const phase1Cancelled = isCancelled();
            if (buildExitCode !== 0 || phase1Cancelled) {
                if (!phase1Cancelled) {
                    run.appendOutput('\r\nBuild for testing failed.\r\n');
                    const leafItems = this.collectLeafItems(itemsToRun);
                    for (const item of leafItems) {
                        run.errored(item, new vscode.TestMessage('Build for testing failed'));
                    }
                }
                const failedBundle = buildBundlePath;
                buildBundlePath = undefined;
                await session.finish({
                    status: phase1Cancelled ? 'cancelled' : 'failed',
                    exitCode: phase1Cancelled ? 0 : buildExitCode,
                    passed: 0,
                    failed: 0,
                    skipped: 0,
                    failures: [],
                    tests: [],
                    includeBuildDiagnostics: !phase1Cancelled,
                    resultBundlePath: failedBundle,
                });
                return;
            }

            if (buildBundlePath) {
                const doneBundle = buildBundlePath;
                buildBundlePath = undefined;
                await removeTransientResultBundle(doneBundle, this.log);
            }
            if (isCancelled()) {
                return;
            }

            // 2. Boot simulator
            if (getDestinationType(config) === 'simulator') {
                const udid = config.simulatorUdid || config.simulatorDevice;
                try {
                    await execFile('xcrun', ['simctl', 'boot', udid]).catch(() => {});
                    if (isCancelled()) { return; }
                    await revealSimulator(udid);
                } catch { /* already booted, or no simulator app to show */ }
                if (isCancelled()) { return; }
            }

            // 3. Start test-without-building AND attach debugger simultaneously
            const folder = vscode.workspace.workspaceFolders?.[0];

            // Attach by pid, scoped to the target device: a simulator app is an ordinary
            // host process, so `--name` would match the same app on another booted simulator.
            // Nothing suspends the test host (xcodebuild owns the launch), so poll for the
            // new pid and rely on XCTest init idling long enough for the attach to land.
            let attachDone: Promise<void> | undefined;
            // Capture the session this run's attach starts, so the post-test stop can
            // reap exactly that session — stopDebugging() with no argument stops ALL
            // sessions, and a run whose attach never happened must not tear down
            // unrelated debugging.
            const testSessionName = `Debug Tests (${config.productName})`;
            let testSession: vscode.DebugSession | undefined;
            sessionCapture = vscode.debug.onDidStartDebugSession((started) => {
                if (!testSession && started.name === testSessionName) {
                    testSession = started;
                }
            });
            if (folder && getDestinationType(config) === 'simulator') {
                const udid = config.simulatorUdid || config.simulatorDevice;
                const query = { udid, productName: config.productName };
                const preLaunchPids = new Set(
                    (await listSimulatorAppProcesses(query)).map((p) => p.pid)
                );
                if (isCancelled()) { return; }
                attachDone = (async () => {
                    // xcodebuild may stage for minutes before launching the host; the abort ends the poll as soon as tests finish.
                    const proc = await waitForNewSimulatorAppProcess(query, preLaunchPids, {
                        timeoutMs: 600000,
                        signal: attachAbort.signal,
                    });
                    if (!proc || isCancelled()) { return; }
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
            } else if (folder && getDestinationType(config) !== 'mac' && !isCancelled()) {
                // A host-side ps poll cannot see on-device processes, so devices keep the name+waitfor attach.
                const debugConfig: vscode.DebugConfiguration = {
                    type: 'lldb-dap',
                    request: 'attach',
                    name: testSessionName,
                    stopOnEntry: false,
                    attachCommands: [
                        `process attach --name ${lldbQuoted(config.productName)} --waitfor --include-existing`,
                    ]
                };
                vscode.debug.startDebugging(folder, debugConfig);
            }

            if (isCancelled()) {
                attachAbort.abort();
                if (attachDone) { await attachDone; }
                return;
            }

            // Run test-without-building (this launches the app, the attach catches it). The stream's file is made only now,
            // so nothing awaited before the run can leave it behind.
            const leafItems = this.collectLeafItems(itemsToRun);
            const stream = this.resultStreamFor(config, run, false);
            activeStream = stream;
            const fallbackBundle = stream?.bundle === undefined
                ? this.nextTestResultBundlePath(config.schemeName)
                : undefined;
            const testCmd = testingViewCommandLine(config, this.rootPath, {
                action: 'test-without-building',
                include: includeFilters,
                exclude: excludeFilters,
                resultBundlePath: fallbackBundle,
                resultStream: stream && { file: stream.file, bundle: stream.bundle },
            }, toolchain);
            const { results, exitCode } = await this.executeAndParse(
                run,
                testCmd,
                token,
                isCancelled,
                stream,
                (chunk) => session.appendLog(chunk),
                (proc) => { activeProc = proc; },
                (stop) => { stopStreamTimer = stop; }
            );
            activeStream = undefined;

            // Let an in-flight attach settle so the stop below sees a registered session.
            attachAbort.abort();
            if (attachDone) { await attachDone; }
            sessionCapture.dispose();
            sessionCapture = undefined;

            const cancelled = isCancelled();
            this.settle(run, results, leafItems, cancelled);

            // Stop exactly the session this run started, if any. mac runs (and runs
            // whose attach never happened) capture nothing and stop nothing.
            if (testSession) {
                vscode.debug.stopDebugging(testSession);
            }

            const summary = results.summary();
            const includeBuildDiagnostics = !cancelled && exitCode !== 0 && summary.failed === 0;
            let xcresult = undefined;
            if (includeBuildDiagnostics) {
                const bundle = stream?.bundle ?? fallbackBundle;
                if (bundle) {
                    xcresult = await readBuildResultBundle(bundle, this.log);
                }
            }
            const status = cancelled
                ? 'cancelled'
                : (exitCode === 0 && summary.failed === 0 ? 'passed' : 'failed');
            await session.finish({
                status,
                exitCode,
                ...summary,
                includeBuildDiagnostics,
                ...(xcresult !== undefined ? { xcresult } : {}),
            });
        } finally {
            attachAbort.abort();
            sessionCapture?.dispose();
            sessionCapture = undefined;
            stopStreamTimer?.();
            stopStreamTimer = undefined;
            activeStream?.dispose();
            activeStream = undefined;
            this.activeRunCleanups.delete(cleanup);
            if (buildBundlePath) {
                await removeTransientResultBundle(buildBundlePath, this.log);
            }
            await session.finish({
                status: isCancelled() ? 'cancelled' : 'failed',
                exitCode: isCancelled() ? 0 : 1,
                passed: 0,
                failed: 0,
                skipped: 0,
                failures: [],
                tests: [],
            });
            run.end();
        }
    }

    private executeAndParse(
        run: vscode.TestRun,
        commandLine: string,
        token: vscode.CancellationToken,
        isCancelled: () => boolean,
        stream?: ResultStreamFile,
        onOutput?: (rawChunk: string) => void,
        onProcess?: (proc: cp.ChildProcess | undefined) => void,
        onStreamTimer?: (stop: (() => void) | undefined) => void,
        agentOptions?: {
            knownIds?: Iterable<string>;
            resolveConsoleId?: (className: string, method: string) => string | undefined;
        }
    ): Promise<{ results: RunResults; exitCode: number }> {
        const results = new RunResults(agentOptions?.knownIds ?? this.index.keys());
        if (isCancelled()) {
            stream?.dispose();
            return Promise.resolve({ results, exitCode: 0 });
        }
        this.activeSpawns++;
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
        streamTimer?.unref();
        const stopTimer = (): void => { if (streamTimer) { clearInterval(streamTimer); } };
        onStreamTimer?.(stopTimer);
        return new Promise<{ results: RunResults; exitCode: number }>((resolve) => {
            const proc = cp.spawn('/bin/zsh', ['-c', commandLine], {
                cwd: this.rootPath,
                env: process.env,
                detached: true,
            });
            onProcess?.(proc);

            let killTimer: NodeJS.Timeout | undefined;
            let finished = false;
            const cancelListener = token.onCancellationRequested(() => {
                killProcessGroup(proc, 'SIGTERM');
                killTimer = setTimeout(() => {
                    if (!finished) { killProcessGroup(proc, 'SIGKILL'); }
                }, 500);
                killTimer.unref();
            });

            let currentTestItem: vscode.TestItem | undefined;
            let buffer = '';

            const handleData = (data: Buffer) => {
                const raw = data.toString();
                onOutput?.(raw);
                buffer += raw;
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    currentTestItem = this.parseLine(run, line, results, currentTestItem, agentOptions?.resolveConsoleId);
                }
            };

            proc.stdout?.on('data', handleData);
            proc.stderr?.on('data', handleData);

            const done = (exitCode: number) => {
                if (finished) { return; }
                finished = true;
                if (killTimer) { clearTimeout(killTimer); }
                onProcess?.(undefined);
                onStreamTimer?.(undefined);
                this.activeSpawns--;
                cancelListener.dispose();
                if (buffer.length > 0) {
                    this.parseLine(run, buffer, results, currentTestItem, agentOptions?.resolveConsoleId);
                }
                stopTimer();
                readStream();
                stream?.dispose();
                resolve({ results, exitCode });
            };

            proc.on('close', (code, signal) => done((signal === 'SIGTERM' || signal === 'SIGKILL') && isCancelled() ? 0 : (code ?? 1)));
            proc.on('error', () => done(1));
        });
    }

    // ── Output parsing ───────────────────────────────────────────

    private parseLine(
        run: vscode.TestRun,
        line: string,
        results: RunResults,
        currentTestItem: vscode.TestItem | undefined,
        resolveConsoleId?: (className: string, method: string) => string | undefined
    ): vscode.TestItem | undefined {
        // Console lines name tests `-[Module.Class method]`: findTestItem maps the module-qualified class to the tree's item.
        const output = line + '\r\n';
        const { parsed, id, decisions } = results.console(
            line,
            resolveConsoleId ?? ((className, method) => this.findTestItem(className, method)?.id)
        );
        const item = id === undefined ? undefined : this.index.get(id);
        switch (parsed?.kind) {
            case 'started':
                run.appendOutput(output, undefined, item);
                this.applyDecisions(run, decisions);
                return item ?? currentTestItem;
            case 'passed':
            case 'failed':
            case 'skipped':
                run.appendOutput(output, undefined, item);
                this.applyDecisions(run, decisions);
                return undefined;
            default:
                // An assertion's line, or output that isn't a test's: with the test running now, if any.
                run.appendOutput(output, undefined, currentTestItem);
                return currentTestItem;
        }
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
