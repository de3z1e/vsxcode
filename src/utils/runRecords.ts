// No vscode import: scripts/run-records-check.js runs this in plain Node.
import { execFile as execFileCallback } from 'child_process';
import type { ExecFileOptionsWithStringEncoding } from 'child_process';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import type { BuildTaskConfig, DestinationType } from '../types/interfaces';
import { workspaceKey, writeWorkspaceMarker } from './coreDataCodegen';
import { crashStopDescription } from './debugStops';
import type { StoppedEventBody } from './debugStops';
import { getDestinationType } from './destination';
import type { XcodeToolchain } from './xcodeToolchain';

const execFile = promisify(execFileCallback) as (
    file: string,
    args?: ReadonlyArray<string>,
    options?: ExecFileOptionsWithStringEncoding
) => Promise<{ stdout: string; stderr: string }>;

const RUNS_SEGMENTS = ['Library', 'Developer', 'VSCode', 'Runs'];
const LATEST_FILE = 'latest.json';
const LATEST_LOCK_FILE = '.latest.lock';
const WORKSPACE_MARKER_FILE = 'workspace.json';
const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_BASE_MS = 10;
const LOCK_RETRY_MAX_MS = 50;

export const RUN_RECORD_SCHEMA_VERSION = 1 as const;
export const MAX_LOG_BYTES = 10 * 1024 * 1024;
export const MAX_RETAINED_RUNS = 20;
export const MAX_LAUNCH_TAIL_LINES = 50;
export const MAX_LINE_BYTES = 4 * 1024;
export const DEFAULT_DEBOUNCE_MS = 500;
export const TRANSIENT_RESULT_PREFIX = 'vsxcode-build-result-';
const XCRESULTTOOL_MAX_BUFFER = 64 * 1024 * 1024;
const XCRESULTTOOL_TIMEOUT_MS = 15_000;
const TRUNCATION_FOOTER = '\n[VSXcode] log output truncated at 10 MB\n';

export type RunKind = 'build' | 'test' | 'launch';
export type RunStatus = 'running' | 'passed' | 'failed' | 'cancelled';
export type BuildRunAction = 'build' | 'build-for-testing' | 'build-install';

export interface RunDestination {
    type: DestinationType;
    name: string;
    udid?: string;
}

export interface DiagnosticNote {
    file?: string;
    line?: number;
    message: string;
}

export interface BuildDiagnostic {
    severity: 'error' | 'warning';
    file?: string;
    line?: number;
    column?: number;
    message: string;
    targetName?: string;
    issueType?: string;
    notes?: DiagnosticNote[];
}

export interface BuildRunPayload {
    action: BuildRunAction;
    errorCount: number;
    warningCount: number;
    errors: BuildDiagnostic[];
    warnings: BuildDiagnostic[];
}

export interface TestFailureMessage {
    text: string;
    file?: string;
    line?: number;
}

export interface TestFailureRecord {
    id: string;
    durationMs?: number;
    messages: TestFailureMessage[];
}

export interface TestCaseRecord {
    id: string;
    status: 'passed' | 'failed' | 'skipped';
    durationMs?: number;
}

export interface TestRunPayload {
    passed: number;
    failed: number;
    skipped: number;
    failures: TestFailureRecord[];
    tests: TestCaseRecord[];
    buildErrors?: BuildDiagnostic[];
    buildWarnings?: BuildDiagnostic[];
}

export interface LaunchRunPayload {
    pid?: number;
    crashReason?: string;
    logLineCount: number;
    tailLines: string[];
}

export interface RunRecordBase {
    schemaVersion: typeof RUN_RECORD_SCHEMA_VERSION;
    id: string;
    kind: RunKind;
    status: RunStatus;
    writerPid: number;
    startedAt: string;
    endedAt?: string;
    durationMs?: number;
    exitCode?: number;
    workspacePath: string;
    projectFile: string;
    schemeName: string;
    targetName: string;
    configuration: string;
    destination: RunDestination;
    bundleId?: string;
    devBundleId: boolean;
    xcodeVersion?: string;
    logPath: string;
    recordPath: string;
    truncated: boolean;
}

export interface BuildRunRecord extends RunRecordBase {
    kind: 'build';
    build: BuildRunPayload;
}

export interface TestRunRecord extends RunRecordBase {
    kind: 'test';
    test: TestRunPayload;
}

export interface LaunchRunRecord extends RunRecordBase {
    kind: 'launch';
    launch: LaunchRunPayload;
}

export type RunRecord = BuildRunRecord | TestRunRecord | LaunchRunRecord;

/** Compact index entry stored in `latest.json`; full errors/failures/tailLines live at `recordPath`. */
export interface RunSummary {
    id: string;
    kind: RunKind;
    status: RunStatus;
    startedAt: string;
    endedAt?: string;
    durationMs?: number;
    exitCode?: number;
    schemeName: string;
    targetName: string;
    configuration: string;
    destination: RunDestination;
    bundleId?: string;
    recordPath: string;
    logPath: string;
    errorCount?: number;
    warningCount?: number;
    passed?: number;
    failed?: number;
    skipped?: number;
    logLineCount?: number;
    crashReason?: string;
}

export interface LatestRunsIndex {
    schemaVersion: typeof RUN_RECORD_SCHEMA_VERSION;
    latest: RunSummary;
    byKind: {
        build?: RunSummary;
        test?: RunSummary;
        launch?: RunSummary;
    };
    lastFailure?: RunSummary;
}

export interface XcresultIssue {
    issueType?: string;
    message?: string;
    targetName?: string;
    sourceURL?: string;
    className?: string;
}

export interface XcresultBuildResults {
    status?: string;
    errorCount?: number;
    warningCount?: number;
    analyzerWarningCount?: number;
    errors?: XcresultIssue[];
    warnings?: XcresultIssue[];
    analyzerWarnings?: XcresultIssue[];
}

export interface StartRunOptions {
    kind: RunKind;
    buildAction?: BuildRunAction;
    workspacePath: string;
    projectFile: string;
    schemeName: string;
    targetName: string;
    configuration: string;
    destination: RunDestination;
    bundleId?: string;
    devBundleId: boolean;
    xcodeVersion?: string;
    /** Override `~/Library/Developer/VSCode/Runs` in tests. */
    runsBase?: string;
    /** Override the 500 ms trailing debounce for mid-run flushes in tests. */
    debounceMs?: number;
    /** Override the 5 s cross-process lock timeout in tests. */
    lockTimeoutMs?: number;
    log?: (message: string) => void;
}

export interface RunMetadataUpdate {
    pid?: number;
    bundleId?: string;
    crashReason?: string;
}

export interface FinishBuildOptions {
    status: Exclude<RunStatus, 'running'>;
    exitCode?: number;
    xcresult?: XcresultBuildResults;
    /** Path to a transient `.xcresult` bundle: read via xcresulttool and removed afterwards. */
    resultBundlePath?: string;
}

export interface FinishTestOptions {
    status: Exclude<RunStatus, 'running'>;
    exitCode?: number;
    passed: number;
    failed: number;
    skipped: number;
    failures: TestFailureRecord[];
    tests: TestCaseRecord[];
    /** When true, also parse `rawLog` for compiler/xcodebuild diagnostics (e.g. build-for-testing or Test task compile failure). */
    includeBuildDiagnostics?: boolean;
    xcresult?: XcresultBuildResults;
    resultBundlePath?: string;
    /** Leave `resultBundlePath` on disk after reading diagnostics instead of removing it as a transient bundle. */
    keepResultBundle?: boolean;
}

export interface FinishLaunchOptions {
    status: Exclude<RunStatus, 'running'>;
    exitCode?: number;
    crashReason?: string;
}

export type FinishRunOptions = FinishBuildOptions | FinishTestOptions | FinishLaunchOptions;

export interface RunRecordSession {
    readonly id: string;
    readonly kind: RunKind;
    readonly recordPath: string;
    readonly logPath: string;
    appendLog(chunk: string): void;
    updateMetadata(update: RunMetadataUpdate): void;
    finish(options: FinishRunOptions): Promise<RunRecord>;
    /** Resolves once all currently queued writes (including initial start writes) have settled. */
    flush(): Promise<void>;
}

// ── Paths & index helpers ────────────────────────────────────────────────────

export function runsBasePath(): string {
    return path.join(os.homedir(), ...RUNS_SEGMENTS);
}

export function runsPathForWorkspace(workspacePath: string, baseOverride?: string): string {
    return path.join(baseOverride ?? runsBasePath(), workspaceKey(workspacePath));
}

export function runDestinationFromConfig(config: BuildTaskConfig): RunDestination {
    const type = getDestinationType(config);
    const name = config.simulatorDevice || (type === 'mac' ? 'My Mac' : '');
    const udid = type === 'simulator'
        ? (config.simulatorUdid || undefined)
        : type === 'device'
            ? (config.simulatorUdid || config.deviceIdentifier || undefined)
            : undefined;
    return udid !== undefined ? { type, name, udid } : { type, name };
}

export function formatXcodeVersion(toolchain: Pick<XcodeToolchain, 'version'>): string | undefined {
    return toolchain.version ? `${toolchain.version.major}.${toolchain.version.minor}` : undefined;
}

export function latestRunsPath(workspacePath: string, baseOverride?: string): string {
    return path.join(runsPathForWorkspace(workspacePath, baseOverride), LATEST_FILE);
}

export async function readLatestRunsIndex(workspacePath: string, baseOverride?: string): Promise<LatestRunsIndex | undefined> {
    try {
        const raw = await fsp.readFile(latestRunsPath(workspacePath, baseOverride), 'utf8');
        const parsed = JSON.parse(raw) as Partial<LatestRunsIndex> | null;
        if (parsed && parsed.schemaVersion === RUN_RECORD_SCHEMA_VERSION && parsed.latest && parsed.byKind) {
            return parsed as LatestRunsIndex;
        }
    } catch { /* missing or unreadable */ }
    return undefined;
}

export async function readRunRecord(recordPath: string): Promise<RunRecord | undefined> {
    try {
        const raw = await fsp.readFile(recordPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<RunRecord> | null;
        if (parsed && parsed.schemaVersion === RUN_RECORD_SCHEMA_VERSION && typeof parsed.id === 'string' && typeof parsed.kind === 'string') {
            return parsed as RunRecord;
        }
    } catch { /* missing or unreadable */ }
    return undefined;
}

// ── Text sanitization ────────────────────────────────────────────────────────

// CSI / OSC / single-char ANSI escape sequences.
const ANSI_PATTERN = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;
// Locale-independent match for buildTasks.ts's TIMESTAMP_LINES prefix (`[2:26:21 PM] ` or `[10:23:21 ] `).
const LAUNCH_TIMESTAMP_PATTERN = /^\[\d{1,2}:\d{2}:\d{2}(?:\s+[^\]]*)?\]\s/;

export function stripAnsi(text: string): string {
    return text.replace(ANSI_PATTERN, '');
}

export function stripLaunchTimestamp(line: string): string {
    return line.replace(LAUNCH_TIMESTAMP_PATTERN, '');
}

// ── Transient .xcresult helpers ──────────────────────────────────────────────

export function createTransientResultBundlePath(): string {
    const tmpRoot = fs.realpathSync.native(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(tmpRoot, TRANSIENT_RESULT_PREFIX));
    return path.join(dir, 'build.xcresult');
}

/** Non-fatal wrapper around `createTransientResultBundlePath()` so an unwritable `tmpdir()` degrades to log-only parsing. */
export function tryCreateTransientResultBundlePath(log: (message: string) => void = () => {}): string | undefined {
    try {
        return createTransientResultBundlePath();
    } catch (error) {
        const message = (error as { message?: string }).message || String(error);
        log(`[run-records] could not create transient result bundle path (using log-only diagnostics): ${message}`);
        return undefined;
    }
}

/** Deletes a transient `.xcresult` and its `vsxcode-build-result-*` parent directory, refusing symlinks or paths outside real `os.tmpdir()`. */
export async function removeTransientResultBundle(bundlePath: string, log: (message: string) => void = () => {}): Promise<boolean> {
    if (!bundlePath || !path.isAbsolute(bundlePath) || !bundlePath.endsWith('.xcresult')) {
        log(`[run-records] refusing to remove non-transient result bundle path: ${bundlePath}`);
        return false;
    }
    const parentDir = path.dirname(bundlePath);
    try {
        const parentStat = await fsp.lstat(parentDir);
        if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
            log(`[run-records] refusing to remove symlinked or non-directory transient bundle parent: ${parentDir}`);
            return false;
        }
        const realTmp = fs.realpathSync.native(os.tmpdir());
        const realParent = fs.realpathSync.native(parentDir);
        if (path.dirname(realParent) !== realTmp || !path.basename(realParent).startsWith(TRANSIENT_RESULT_PREFIX)) {
            log(`[run-records] refusing to remove path outside transient temp boundary: ${bundlePath}`);
            return false;
        }
        await fsp.rm(realParent, { recursive: true, force: true });
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return true;
        }
        const message = (error as { message?: string }).message || String(error);
        log(`[run-records] could not remove transient result bundle ${bundlePath}: ${message}`);
        return false;
    }
}

export async function readBuildResultBundle(bundlePath: string, log: (message: string) => void = () => {}): Promise<XcresultBuildResults | undefined> {
    try {
        if (!fs.existsSync(bundlePath)) {
            return undefined;
        }
        const { stdout } = await execFile(
            'xcrun',
            ['xcresulttool', 'get', 'build-results', '--path', bundlePath, '--compact'],
            { encoding: 'utf8', maxBuffer: XCRESULTTOOL_MAX_BUFFER, timeout: XCRESULTTOOL_TIMEOUT_MS }
        );
        const parsed = JSON.parse(stdout) as XcresultBuildResults | null;
        return parsed && typeof parsed === 'object' ? parsed : undefined;
    } catch (error) {
        const message = (error as { message?: string }).message || String(error);
        log(`[run-records] xcresulttool get build-results failed (falling back to log parser): ${message}`);
        return undefined;
    }
}

// ── Hybrid build diagnostics parser ──────────────────────────────────────────

const PRIMARY_HEADER = /^\s*(.+?):(\d+)(?::(\d+))?:\s+(fatal error|error|warning):\s+(.*)$/;
const STANDALONE_NOTE_HEADER = /^\s*(.+?):(\d+)(?::(\d+))?:\s+note:\s+(.*)$/;
const SNIPPET_SOURCE_LINE = /^\s*(\d+)\s*\|/;
// Matches Swift 6.4 single-column and multi-column tree inline notes (`| \`- note:`, `| | \`- note:`, `|- note:`).
const SNIPPET_INLINE_NOTE = /^\s*\|[\s|]*(?:\|-|`-)\s+note:\s*(.*)$/;
const SNIPPET_CONTINUATION = /^\s*\|/;
const XCODEBUILD_DIAG_LINE = /^\s*xcodebuild:\s+(error|warning):\s+(.*)$/;
const BUILD_STEP_BOUNDARY = /^(?:SwiftCompile\b|SwiftEmitModule\b|CompileSwift\b|CompileC\b|Ld\b|PhaseScriptExecution\b|MergeSwiftModule\b|Failed frontend command:|\*\* BUILD |Command\s+.+\s+failed with a nonzero exit code)/;
const GENERIC_XCODEBUILD_ERROR = /^(?:xcodebuild encountered an error \(\d+\)|Testing cancelled because the build failed\.?)$/;
const XCTEST_ASSERTION_MESSAGE = /^-\[[\w.]+\s+\w+\]\s*:/;
const DIAGNOSTIC_GROUP_SUFFIX = /\s*\[#[^\]]+\]$/;

function canonicalFileForKey(file: string | undefined): string {
    if (!file) {
        return '';
    }
    try {
        return fs.realpathSync.native(file);
    } catch {
        // Synthetic or deleted paths on macOS: normalize `/private/var|tmp|etc` symlinks lexically.
        return file.replace(/^\/private(\/(?:var|tmp|etc)(?:\/|$))/, '$1');
    }
}

function normalizeMessageForKey(message: string): string {
    const cleaned = message.trim().replace(DIAGNOSTIC_GROUP_SUFFIX, '').trim();
    return cleaned.length > 0 ? cleaned[0].toLowerCase() + cleaned.slice(1) : '';
}

function diagnosticDedupKey(severity: 'error' | 'warning', file: string | undefined, line: number | undefined, message: string): string {
    return `${severity}|${canonicalFileForKey(file)}|${line ?? ''}|${normalizeMessageForKey(message)}`;
}

function noteDedupKey(note: DiagnosticNote): string {
    return `${canonicalFileForKey(note.file)}|${note.line ?? ''}|${normalizeMessageForKey(note.message)}`;
}

function appendUniqueNote(target: BuildDiagnostic, note: DiagnosticNote): void {
    target.notes ??= [];
    const key = noteDedupKey(note);
    if (!target.notes.some((existing) => noteDedupKey(existing) === key)) {
        target.notes.push(note);
    }
}

function parseSourceUrl(sourceURL: string | undefined, className: string | undefined): {
    file?: string;
    line?: number;
    column?: number;
    targetName?: string;
} {
    if (!sourceURL) {
        return {};
    }
    const hashIndex = sourceURL.indexOf('#');
    const urlPart = hashIndex >= 0 ? sourceURL.slice(0, hashIndex) : sourceURL;
    const fragment = hashIndex >= 0 ? sourceURL.slice(hashIndex + 1) : '';
    const params = new URLSearchParams(fragment);

    let targetName: string | undefined;
    const rawXcodeLocation = params.get('XcodeLocation');
    if (rawXcodeLocation) {
        try {
            let decoded = rawXcodeLocation;
            if (decoded.startsWith('%')) {
                decoded = decodeURIComponent(decoded);
            }
            const parsed = JSON.parse(decoded) as { Selection?: { Targets?: unknown[] } };
            const firstTarget = parsed?.Selection?.Targets?.[0];
            if (typeof firstTarget === 'string' && firstTarget.length > 0) {
                targetName = firstTarget;
            }
        } catch { /* ignore malformed XcodeLocation */ }
    }

    const rawLine = params.get('StartingLineNumber');
    const rawCol = params.get('StartingColumnNumber');
    const parsedLine = rawLine !== null && rawLine !== '' ? Number(rawLine) : undefined;
    const parsedCol = rawCol !== null && rawCol !== '' ? Number(rawCol) : undefined;
    // DVTTextDocumentLocation encodes 0-based line/column; guard against NSNotFound (2^63-1).
    const line = parsedLine !== undefined && Number.isSafeInteger(parsedLine) && parsedLine >= 0 ? parsedLine + 1 : undefined;
    const column = line !== undefined && parsedCol !== undefined && Number.isSafeInteger(parsedCol) && parsedCol >= 0 ? parsedCol + 1 : undefined;

    const isTextDoc = className === 'DVTTextDocumentLocation' || line !== undefined;
    if (!isTextDoc) {
        return { targetName };
    }

    let file: string | undefined;
    if (urlPart.startsWith('file://')) {
        try {
            file = fileURLToPath(urlPart);
        } catch {
            try {
                file = decodeURIComponent(urlPart.slice('file://'.length));
            } catch {
                file = urlPart.slice('file://'.length);
            }
        }
    } else if (urlPart.length > 0) {
        file = urlPart;
    }

    return { file, line, column, targetName };
}

/** Merges compiler/xcodebuild log diagnostics (with notes) and `xcresulttool` issues without duplicating primaries. */
export function parseBuildDiagnostics(
    rawLog: string,
    xcresult?: XcresultBuildResults
): { errors: BuildDiagnostic[]; warnings: BuildDiagnostic[] } {
    const errors: BuildDiagnostic[] = [];
    const warnings: BuildDiagnostic[] = [];
    const byKey = new Map<string, BuildDiagnostic>();

    const addOrFind = (diag: BuildDiagnostic): BuildDiagnostic => {
        const key = diagnosticDedupKey(diag.severity, diag.file, diag.line, diag.message);
        const existing = byKey.get(key);
        if (existing) {
            if (existing.column === undefined && diag.column !== undefined) {
                existing.column = diag.column;
            }
            if (!existing.targetName && diag.targetName) {
                existing.targetName = diag.targetName;
            }
            if (!existing.issueType && diag.issueType) {
                existing.issueType = diag.issueType;
            }
            return existing;
        }
        byKey.set(key, diag);
        if (diag.severity === 'error') {
            errors.push(diag);
        } else {
            warnings.push(diag);
        }
        return diag;
    };

    const lines = stripAnsi(rawLog).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    let activePrimary: BuildDiagnostic | undefined;
    let activeSnippetFile: string | undefined;
    let lastSnippetLine: number | undefined;

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) {
            // Blank lines separate a primary snippet from its cross-file note block; keep activePrimary.
            lastSnippetLine = undefined;
            continue;
        }
        if (BUILD_STEP_BOUNDARY.test(trimmed)) {
            activePrimary = undefined;
            activeSnippetFile = undefined;
            lastSnippetLine = undefined;
            continue;
        }

        if (activePrimary) {
            const sourceLineMatch = SNIPPET_SOURCE_LINE.exec(rawLine);
            if (sourceLineMatch) {
                const num = Number(sourceLineMatch[1]);
                if (Number.isSafeInteger(num) && num > 0) {
                    lastSnippetLine = num;
                }
                continue;
            }

            const inlineNoteMatch = SNIPPET_INLINE_NOTE.exec(rawLine);
            if (inlineNoteMatch) {
                const message = inlineNoteMatch[1].trim();
                if (message.length > 0) {
                    appendUniqueNote(activePrimary, {
                        ...(activeSnippetFile !== undefined ? { file: activeSnippetFile } : {}),
                        ...(lastSnippetLine !== undefined ? { line: lastSnippetLine } : {}),
                        message,
                    });
                }
                continue;
            }

            if (SNIPPET_CONTINUATION.test(rawLine)) {
                // Keep `lastSnippetLine` across `|- error:` / caret lines so a following `` `- note: `` keeps the line number.
                continue;
            }
        }

        const xbMatch = XCODEBUILD_DIAG_LINE.exec(rawLine);
        if (xbMatch) {
            const severity = xbMatch[1] as 'error' | 'warning';
            const message = xbMatch[2].trim();
            if (message.length > 0) {
                activePrimary = addOrFind({ severity, message });
                activeSnippetFile = undefined;
                lastSnippetLine = undefined;
            }
            continue;
        }

        const primaryMatch = PRIMARY_HEADER.exec(rawLine);
        if (primaryMatch) {
            const file = primaryMatch[1];
            const parsedLine = Number(primaryMatch[2]);
            const parsedCol = primaryMatch[3] !== undefined ? Number(primaryMatch[3]) : undefined;
            const severity: 'error' | 'warning' = primaryMatch[4] === 'warning' ? 'warning' : 'error';
            const message = primaryMatch[5].trim();
            // XCTest assertion lines (`<file>:<line>: error: -[Module.Class method] : ...`) are test failures, not compiler errors.
            if (XCTEST_ASSERTION_MESSAGE.test(message)) {
                continue;
            }
            // Preserve strict 1-based line invariant: omit line & column when compiler reports line 0 (`<unknown>:0:`).
            const line = Number.isSafeInteger(parsedLine) && parsedLine > 0 ? parsedLine : undefined;
            const column = line !== undefined && parsedCol !== undefined && Number.isSafeInteger(parsedCol) && parsedCol > 0 ? parsedCol : undefined;
            const cleanFile = file === '<unknown>' ? undefined : file;
            activePrimary = addOrFind({
                severity,
                ...(cleanFile !== undefined ? { file: cleanFile } : {}),
                ...(line !== undefined ? { line } : {}),
                ...(column !== undefined ? { column } : {}),
                message,
            });
            activeSnippetFile = cleanFile;
            lastSnippetLine = undefined;
            continue;
        }

        const noteHeaderMatch = STANDALONE_NOTE_HEADER.exec(rawLine);
        if (noteHeaderMatch) {
            const file = noteHeaderMatch[1] === '<unknown>' ? undefined : noteHeaderMatch[1];
            const parsedLine = Number(noteHeaderMatch[2]);
            const line = Number.isSafeInteger(parsedLine) && parsedLine > 0 ? parsedLine : undefined;
            const message = noteHeaderMatch[4].trim();
            if (activePrimary && message.length > 0) {
                appendUniqueNote(activePrimary, {
                    ...(file !== undefined ? { file } : {}),
                    ...(line !== undefined ? { line } : {}),
                    message,
                });
            }
            activeSnippetFile = file;
            lastSnippetLine = line;
            continue;
        }
    }

    if (xcresult) {
        const hadSpecificXcresultErrors = Array.isArray(xcresult.errors) && xcresult.errors.some((issue) => {
            const msg = typeof issue.message === 'string' ? issue.message.trim() : '';
            return msg.length > 0 && !GENERIC_XCODEBUILD_ERROR.test(msg);
        });
        const hadSpecificErrors = errors.length > 0 || hadSpecificXcresultErrors;
        const mergeIssues = (issues: readonly XcresultIssue[] | undefined, severity: 'error' | 'warning'): void => {
            if (!Array.isArray(issues)) {
                return;
            }
            for (const issue of issues) {
                const message = typeof issue.message === 'string' ? issue.message.trim() : '';
                if (!message) {
                    continue;
                }
                if (severity === 'error' && hadSpecificErrors && GENERIC_XCODEBUILD_ERROR.test(message)) {
                    continue;
                }
                const loc = parseSourceUrl(issue.sourceURL, issue.className);
                const targetName = (typeof issue.targetName === 'string' && issue.targetName.length > 0)
                    ? issue.targetName
                    : loc.targetName;
                const issueType = typeof issue.issueType === 'string' && issue.issueType.length > 0 ? issue.issueType : undefined;
                addOrFind({
                    severity,
                    ...(loc.file !== undefined ? { file: loc.file } : {}),
                    ...(loc.line !== undefined ? { line: loc.line } : {}),
                    ...(loc.column !== undefined ? { column: loc.column } : {}),
                    message,
                    ...(targetName !== undefined ? { targetName } : {}),
                    ...(issueType !== undefined ? { issueType } : {}),
                });
            }
        };
        mergeIssues(xcresult.errors, 'error');
        mergeIssues(xcresult.warnings, 'warning');
        mergeIssues(xcresult.analyzerWarnings, 'warning');
    }

    return { errors, warnings };
}

// ── Run ID, atomic writes, serialization & retention ─────────────────────────

let runSequence = 0;
let tmpSequence = 0;
const workspaceChains = new Map<string, Promise<void>>();
const activeRunIds = new Set<string>();

function nextRunId(now: Date, kind: RunKind): string {
    runSequence = (runSequence + 1) % 10_000;
    const pad = (value: number, width: number): string => String(value).padStart(width, '0');
    const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1, 2)}${pad(now.getUTCDate(), 2)}-${pad(now.getUTCHours(), 2)}${pad(now.getUTCMinutes(), 2)}${pad(now.getUTCSeconds(), 2)}-${pad(now.getUTCMilliseconds(), 3)}`;
    return `${stamp}-${pad(runSequence, 4)}-p${process.pid}-${kind}`;
}

async function tryAcquireWorkspaceLock(runsDir: string, lockPath: string): Promise<bigint | undefined> {
    const tmpPath = path.join(runsDir, `${LATEST_LOCK_FILE}.tmp.${process.pid}.${++tmpSequence}`);
    try {
        await fsp.writeFile(tmpPath, `${process.pid}\n`, 'utf8');
        const tmpStat = await fsp.stat(tmpPath, { bigint: true });
        try {
            await fsp.link(tmpPath, lockPath);
            return tmpStat.ino;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'EEXIST') {
                return undefined;
            }
            if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EXDEV') {
                let fh: fsp.FileHandle | undefined;
                let fhIno: bigint | undefined;
                try {
                    fh = await fsp.open(lockPath, 'wx');
                    fhIno = (await fh.stat({ bigint: true })).ino;
                    await fh.writeFile(`${process.pid}\n`, 'utf8');
                    return fhIno;
                } catch (openErr) {
                    if ((openErr as NodeJS.ErrnoException).code === 'EEXIST') {
                        return undefined;
                    }
                    if (fh !== undefined && fhIno !== undefined) {
                        const cur = await fsp.lstat(lockPath, { bigint: true }).catch(() => undefined);
                        if (cur && cur.ino === fhIno) {
                            await fsp.rm(lockPath, { force: true }).catch(() => undefined);
                        }
                    }
                    throw openErr;
                } finally {
                    await fh?.close().catch(() => undefined);
                }
            }
            throw error;
        }
    } finally {
        await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    }
}

async function withWorkspaceFileLock(
    runsDir: string,
    job: () => Promise<void>,
    timeoutMs: number = LOCK_TIMEOUT_MS
): Promise<void> {
    const lockPath = path.join(runsDir, LATEST_LOCK_FILE);
    const deadline = Date.now() + timeoutMs;
    let acquiredIno: bigint | undefined;
    let attempt = 0;

    while (acquiredIno === undefined) {
        try {
            acquiredIno = await tryAcquireWorkspaceLock(runsDir, lockPath);
        } catch {
            // Unwritable or missing runsDir: run directly so caller handles non-fatally without spinning.
            await job();
            return;
        }
        if (acquiredIno !== undefined) {
            break;
        }

        let fastRetry = false;
        try {
            const stat = await fsp.lstat(lockPath, { bigint: true });
            let deadOwner = false;
            if (stat.isFile()) {
                try {
                    const raw = await fsp.readFile(lockPath, 'utf8');
                    const ownerPid = Number(raw.trim());
                    deadOwner = Number.isSafeInteger(ownerPid) && ownerPid > 0 && !isProcessAlive(ownerPid);
                } catch {
                    // Unreadable lock file falls back to mtime expiration below.
                }
            }
            const expired = Date.now() - Number(stat.mtimeMs) > LOCK_STALE_MS;
            if (deadOwner || expired) {
                // Jittered re-check reduces synchronized wakeups when two windows recover the same dead lock.
                await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 20)));
                const recheck = await fsp.lstat(lockPath, { bigint: true }).catch(() => undefined);
                if (recheck && recheck.ino === stat.ino) {
                    try {
                        await fsp.rm(lockPath, { recursive: recheck.isDirectory(), force: true });
                        fastRetry = true;
                    } catch {
                        // Unremovable lock entry: fall through to bounded backoff + deadline.
                    }
                }
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                fastRetry = true;
            }
        }

        if (Date.now() >= deadline) {
            break;
        }
        attempt += 1;
        if (fastRetry && attempt <= 3) {
            continue;
        }
        const delay = Math.min(LOCK_RETRY_MAX_MS, LOCK_RETRY_BASE_MS + (attempt - 1) * 5) + Math.floor(Math.random() * 10);
        await new Promise((r) => setTimeout(r, delay));
    }

    try {
        await job();
    } finally {
        if (acquiredIno !== undefined) {
            try {
                const cur = await fsp.lstat(lockPath, { bigint: true }).catch(() => undefined);
                if (cur && cur.ino === acquiredIno) {
                    await fsp.rm(lockPath, { force: true }).catch(() => undefined);
                }
            } catch { /* already gone */ }
        }
    }
}

function enqueueWorkspaceOp(runsDir: string, job: () => Promise<void>, lockTimeoutMs?: number): Promise<void> {
    const key = path.resolve(runsDir);
    const prev = workspaceChains.get(key) ?? Promise.resolve();
    const runLocked = (): Promise<void> => withWorkspaceFileLock(runsDir, job, lockTimeoutMs);
    const next = prev.then(runLocked, runLocked);
    const tail = next.then(
        () => { if (workspaceChains.get(key) === tail) { workspaceChains.delete(key); } },
        () => { if (workspaceChains.get(key) === tail) { workspaceChains.delete(key); } }
    );
    workspaceChains.set(key, tail);
    return next;
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
    const tmpPath = `${filePath}.tmp.${process.pid}.${++tmpSequence}`;
    const payload = JSON.stringify(value, null, 2) + '\n';
    try {
        await fsp.writeFile(tmpPath, payload, 'utf8');
        await fsp.rename(tmpPath, filePath);
    } catch (error) {
        await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
        throw error;
    }
}

function isProcessAlive(pid: unknown): boolean {
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function summaryOf(record: RunRecord): RunSummary {
    const base: RunSummary = {
        id: record.id,
        kind: record.kind,
        status: record.status,
        startedAt: record.startedAt,
        ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
        ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
        ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
        schemeName: record.schemeName,
        targetName: record.targetName,
        configuration: record.configuration,
        destination: record.destination,
        ...(record.bundleId !== undefined ? { bundleId: record.bundleId } : {}),
        recordPath: record.recordPath,
        logPath: record.logPath,
    };
    if (record.kind === 'build') {
        base.errorCount = record.build.errorCount;
        base.warningCount = record.build.warningCount;
    } else if (record.kind === 'test') {
        base.passed = record.test.passed;
        base.failed = record.test.failed;
        base.skipped = record.test.skipped;
    } else {
        base.logLineCount = record.launch.logLineCount;
        if (record.launch.crashReason !== undefined) {
            base.crashReason = record.launch.crashReason;
        }
    }
    return base;
}

function shouldReplaceSummary(existing: RunSummary | undefined, incoming: RunSummary): boolean {
    if (!existing) {
        return true;
    }
    if (incoming.id > existing.id) {
        return true;
    }
    if (incoming.id === existing.id) {
        if (existing.status !== 'running' && incoming.status === 'running') {
            return false;
        }
        return true;
    }
    return false;
}

async function updateLatestIndexUnlocked(runsDir: string, incoming: RunSummary): Promise<LatestRunsIndex> {
    const latestFile = path.join(runsDir, LATEST_FILE);
    let existing: Partial<LatestRunsIndex> | undefined;
    try {
        existing = JSON.parse(await fsp.readFile(latestFile, 'utf8')) as Partial<LatestRunsIndex>;
    } catch {
        existing = undefined;
    }
    const byKind: LatestRunsIndex['byKind'] = { ...(existing?.byKind ?? {}) };
    if (shouldReplaceSummary(byKind[incoming.kind], incoming)) {
        byKind[incoming.kind] = incoming;
    }
    const latest = shouldReplaceSummary(existing?.latest, incoming) ? incoming : (existing?.latest ?? incoming);
    let lastFailure = existing?.lastFailure;
    if (incoming.status === 'failed' && shouldReplaceSummary(lastFailure, incoming)) {
        lastFailure = incoming;
    }
    // Order-independent resolution invariant: clear lastFailure once a newer run of the same kind has passed,
    // regardless of whether the passing run committed before or after an older failing run in concurrent finishes.
    if (lastFailure) {
        const latestSameKind = byKind[lastFailure.kind];
        if (latestSameKind && latestSameKind.status === 'passed' && latestSameKind.id > lastFailure.id) {
            lastFailure = undefined;
        }
    }
    const updated: LatestRunsIndex = {
        schemaVersion: RUN_RECORD_SCHEMA_VERSION,
        latest,
        byKind,
        ...(lastFailure !== undefined ? { lastFailure } : {}),
    };
    await writeJsonAtomic(latestFile, updated);
    return updated;
}

async function pruneOldRunsUnlocked(runsDir: string, index: LatestRunsIndex | undefined): Promise<void> {
    let entries: fs.Dirent[];
    try {
        entries = await fsp.readdir(runsDir, { withFileTypes: true });
    } catch {
        return;
    }
    const jsonIds = entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && entry.name !== LATEST_FILE && entry.name !== WORKSPACE_MARKER_FILE)
        .map((entry) => entry.name.slice(0, -'.json'.length))
        .sort(); // Lexicographical UTC runId order: oldest first, newest last.

    if (jsonIds.length <= MAX_RETAINED_RUNS) {
        return;
    }

    const protectedIds = new Set<string>(activeRunIds);
    if (index) {
        protectedIds.add(index.latest.id);
        if (index.byKind.build) { protectedIds.add(index.byKind.build.id); }
        if (index.byKind.test) { protectedIds.add(index.byKind.test.id); }
        if (index.byKind.launch) { protectedIds.add(index.byKind.launch.id); }
        if (index.lastFailure) { protectedIds.add(index.lastFailure.id); }
    }

    const excess = jsonIds.length - MAX_RETAINED_RUNS;
    let removed = 0;
    for (const id of jsonIds) {
        if (removed >= excess) {
            break;
        }
        if (protectedIds.has(id)) {
            continue;
        }
        const recordFile = path.join(runsDir, `${id}.json`);
        try {
            const parsed = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as Partial<RunRecord> | null;
            // Preserve live sibling-window 'running' records, but prune orphaned records from dead processes.
            if (parsed?.status === 'running' && isProcessAlive(parsed.writerPid)) {
                continue;
            }
        } catch {
            // Unreadable json is eligible for pruning.
        }
        await fsp.rm(recordFile, { force: true }).catch(() => undefined);
        await fsp.rm(path.join(runsDir, `${id}.log`), { force: true }).catch(() => undefined);
        removed += 1;
    }
}

// ── Active run session ───────────────────────────────────────────────────────

function clipUtf8Bytes(text: string, maxBytes: number): string {
    const buf = Buffer.from(text, 'utf8');
    if (buf.length <= maxBytes) {
        return text;
    }
    let end = maxBytes;
    // Step back past any trailing UTF-8 continuation bytes (10xxxxxx) and incomplete lead byte.
    while (end > 0 && (buf[end] & 0xC0) === 0x80) {
        end -= 1;
    }
    return buf.subarray(0, end).toString('utf8');
}

/** Starts a session synchronously so early output chunks aren't dropped; disk setup and writes run asynchronously and non-fatally. */
export function startRun(options: StartRunOptions): RunRecordSession {
    const now = new Date();
    const startedMs = now.getTime();
    const id = nextRunId(now, options.kind);
    const runsDir = runsPathForWorkspace(options.workspacePath, options.runsBase);
    const recordPath = path.join(runsDir, `${id}.json`);
    const logPath = path.join(runsDir, `${id}.log`);
    const log = options.log ?? (() => {});
    const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    const lockTimeoutMs = options.lockTimeoutMs;

    activeRunIds.add(id);

    let bundleId = options.bundleId;
    let launchPid: number | undefined;
    let launchCrashReason: string | undefined;
    let truncated = false;
    let diskBytesWritten = 0;
    let rawLogBytes = 0;
    const rawLogChunks: string[] = [];

    // Launch-only ring buffer for tailLines[] (kept bounded even after .log hits 10 MB).
    let logLineCount = 0;
    const tailLines: string[] = [];
    let partialLine = '';
    let partialLineClipped = false;
    let pendingCR = false;

    let finished = false;
    let finishPromise: Promise<RunRecord> | undefined;
    let debounceTimer: NodeJS.Timeout | undefined;
    let pendingLatestRefresh = false;

    let logStream: fs.WriteStream | undefined;
    let streamFailed = false;
    let streamReady = false;
    const pendingDiskChunks: string[] = [];

    const buildRecord = (
        status: RunStatus,
        terminal?: {
            endedAt: string;
            durationMs: number;
            exitCode?: number;
            build?: BuildRunPayload;
            test?: TestRunPayload;
            crashReason?: string;
        }
    ): RunRecord => {
        const base: RunRecordBase = {
            schemaVersion: RUN_RECORD_SCHEMA_VERSION,
            id,
            kind: options.kind,
            status,
            writerPid: process.pid,
            startedAt: now.toISOString(),
            ...(terminal ? { endedAt: terminal.endedAt, durationMs: terminal.durationMs } : {}),
            ...(terminal?.exitCode !== undefined ? { exitCode: terminal.exitCode } : {}),
            workspacePath: options.workspacePath,
            projectFile: options.projectFile,
            schemeName: options.schemeName,
            targetName: options.targetName,
            configuration: options.configuration,
            destination: options.destination,
            ...(bundleId !== undefined ? { bundleId } : {}),
            devBundleId: options.devBundleId,
            ...(options.xcodeVersion !== undefined ? { xcodeVersion: options.xcodeVersion } : {}),
            logPath,
            recordPath,
            truncated,
        };
        if (options.kind === 'build') {
            return {
                ...base,
                kind: 'build',
                build: terminal?.build ?? {
                    action: options.buildAction ?? 'build',
                    errorCount: 0,
                    warningCount: 0,
                    errors: [],
                    warnings: [],
                },
            };
        }
        if (options.kind === 'test') {
            return {
                ...base,
                kind: 'test',
                test: terminal?.test ?? { passed: 0, failed: 0, skipped: 0, failures: [], tests: [] },
            };
        }
        const currentTail = partialLine.length > 0
            ? [...tailLines, stripLaunchTimestamp(partialLine)].slice(-MAX_LAUNCH_TAIL_LINES)
            : [...tailLines];
        const recordedCrashReason = status === 'running'
            ? launchCrashReason
            : status === 'failed'
                ? (terminal?.crashReason ?? launchCrashReason)
                : undefined;
        return {
            ...base,
            kind: 'launch',
            launch: {
                ...(launchPid !== undefined ? { pid: launchPid } : {}),
                ...(recordedCrashReason !== undefined ? { crashReason: recordedCrashReason } : {}),
                logLineCount: logLineCount + (partialLine.length > 0 ? 1 : 0),
                tailLines: currentTail,
            },
        };
    };

    const writeChunkToStream = (text: string): void => {
        if (streamFailed) {
            return;
        }
        if (!streamReady) {
            pendingDiskChunks.push(text);
            return;
        }
        try {
            logStream?.write(text);
        } catch (error) {
            streamFailed = true;
            log(`[run-records] log stream write failed: ${(error as { message?: string }).message || String(error)}`);
        }
    };

    const closeLogStream = (): Promise<void> => {
        const stream = logStream;
        if (!stream || streamFailed) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            let settled = false;
            const done = (): void => {
                if (settled) { return; }
                settled = true;
                resolve();
            };
            stream.once('finish', done);
            stream.once('close', done);
            stream.once('error', done);
            try {
                stream.end();
            } catch {
                done();
            }
        });
    };

    // Per-session write chain: initial setup runs first, then mid-run flushes, then finish() drains before terminal write.
    let writeChain: Promise<void> = (async () => {
        try {
            await fsp.mkdir(runsDir, { recursive: true });
            await writeWorkspaceMarker(runsDir, options.workspacePath).catch((error) => {
                log(`[run-records] could not write workspace marker: ${(error as { message?: string }).message || String(error)}`);
            });
            if (!finished) {
                logStream = fs.createWriteStream(logPath, { encoding: 'utf8' });
                logStream.on('error', (error) => {
                    streamFailed = true;
                    log(`[run-records] log stream error: ${error.message}`);
                });
                streamReady = true;
                for (const buffered of pendingDiskChunks.splice(0)) {
                    writeChunkToStream(buffered);
                }
                const initialRecord = buildRecord('running');
                await writeJsonAtomic(recordPath, initialRecord);
                if (!finished) {
                    await enqueueWorkspaceOp(runsDir, async () => {
                        if (!finished) {
                            await updateLatestIndexUnlocked(runsDir, summaryOf(initialRecord));
                        }
                    }, lockTimeoutMs);
                }
            } else {
                // finish() arrived before mkdir completed; flush any buffered chunks directly when finish() writes.
                streamReady = true;
                logStream = fs.createWriteStream(logPath, { encoding: 'utf8' });
                logStream.on('error', (error) => {
                    streamFailed = true;
                    log(`[run-records] log stream error: ${error.message}`);
                });
                for (const buffered of pendingDiskChunks.splice(0)) {
                    writeChunkToStream(buffered);
                }
            }
        } catch (error) {
            streamFailed = true;
            pendingDiskChunks.length = 0;
            log(`[run-records] could not initialize run ${id}: ${(error as { message?: string }).message || String(error)}`);
        }
    })();

    const enqueueMidRunWrite = (shouldRefreshLatest: boolean): void => {
        writeChain = writeChain.then(async () => {
            if (finished) {
                return;
            }
            try {
                const snapshot = buildRecord('running');
                await writeJsonAtomic(recordPath, snapshot);
                if (shouldRefreshLatest && !finished) {
                    await enqueueWorkspaceOp(runsDir, async () => {
                        if (!finished) {
                            await updateLatestIndexUnlocked(runsDir, summaryOf(snapshot));
                        }
                    }, lockTimeoutMs);
                }
            } catch (error) {
                log(`[run-records] mid-run flush failed for ${id}: ${(error as { message?: string }).message || String(error)}`);
            }
        });
    };

    const flushMidRunNow = (refreshLatest: boolean): void => {
        if (finished) {
            return;
        }
        if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = undefined;
        }
        const shouldRefreshLatest = refreshLatest || pendingLatestRefresh;
        pendingLatestRefresh = false;
        enqueueMidRunWrite(shouldRefreshLatest);
    };

    const scheduleMidRunFlush = (refreshLatest: boolean): void => {
        if (finished) {
            return;
        }
        if (refreshLatest) {
            pendingLatestRefresh = true;
        }
        if (debounceTimer) {
            return;
        }
        debounceTimer = setTimeout(() => {
            debounceTimer = undefined;
            if (finished) {
                return;
            }
            const shouldRefreshLatest = pendingLatestRefresh;
            pendingLatestRefresh = false;
            enqueueMidRunWrite(shouldRefreshLatest);
        }, debounceMs);
        debounceTimer.unref();
    };

    const recordLaunchLines = (text: string): void => {
        let input = text;
        if (pendingCR && input.startsWith('\n')) {
            input = input.slice(1);
        }
        pendingCR = input.endsWith('\r');
        const normalized = input.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        let start = 0;
        for (;;) {
            const nl = normalized.indexOf('\n', start);
            if (nl < 0) {
                const rest = normalized.slice(start);
                if (rest.length > 0 && !partialLineClipped) {
                    const combined = partialLine + rest;
                    if (Buffer.byteLength(combined, 'utf8') > MAX_LINE_BYTES) {
                        partialLine = clipUtf8Bytes(combined, MAX_LINE_BYTES);
                        partialLineClipped = true;
                    } else {
                        partialLine = combined;
                    }
                }
                break;
            }
            const piece = normalized.slice(start, nl);
            let completeLine: string;
            if (partialLineClipped) {
                completeLine = partialLine;
            } else {
                completeLine = clipUtf8Bytes(partialLine + piece, MAX_LINE_BYTES);
            }
            partialLine = '';
            partialLineClipped = false;
            logLineCount += 1;
            tailLines.push(stripLaunchTimestamp(completeLine));
            if (tailLines.length > MAX_LAUNCH_TAIL_LINES) {
                tailLines.shift();
            }
            start = nl + 1;
        }
    };

    return {
        id,
        kind: options.kind,
        recordPath,
        logPath,

        appendLog(chunk: string): void {
            if (finished || chunk.length === 0) {
                return;
            }
            const clean = stripAnsi(chunk);
            if (options.kind === 'launch') {
                recordLaunchLines(clean);
                scheduleMidRunFlush(false);
            }
            if (!truncated) {
                const chunkBytes = Buffer.byteLength(clean, 'utf8');
                const remaining = MAX_LOG_BYTES - diskBytesWritten;
                if (chunkBytes <= remaining) {
                    diskBytesWritten += chunkBytes;
                    writeChunkToStream(clean);
                    if (options.kind !== 'launch') {
                        rawLogBytes += chunkBytes;
                        rawLogChunks.push(clean);
                    }
                } else {
                    if (remaining > 0) {
                        const slice = clipUtf8Bytes(clean, remaining);
                        const sliceBytes = Buffer.byteLength(slice, 'utf8');
                        diskBytesWritten += sliceBytes;
                        writeChunkToStream(slice);
                        if (options.kind !== 'launch' && rawLogBytes < MAX_LOG_BYTES) {
                            rawLogBytes += sliceBytes;
                            rawLogChunks.push(slice);
                        }
                    }
                    truncated = true;
                    writeChunkToStream(TRUNCATION_FOOTER);
                }
            }
        },

        updateMetadata(update: RunMetadataUpdate): void {
            if (finished) {
                return;
            }
            let changed = false;
            let flushNow = false;
            if (update.pid !== undefined && update.pid !== launchPid) {
                launchPid = update.pid;
                changed = true;
            }
            if (update.bundleId !== undefined && update.bundleId !== bundleId) {
                bundleId = update.bundleId;
                changed = true;
            }
            if (update.crashReason !== undefined && launchCrashReason === undefined) {
                const trimmed = update.crashReason.trim();
                if (trimmed.length > 0) {
                    launchCrashReason = trimmed;
                    changed = true;
                    flushNow = true;
                }
            }
            if (flushNow) {
                flushMidRunNow(true);
            } else if (changed) {
                scheduleMidRunFlush(true);
            }
        },

        flush(): Promise<void> {
            return writeChain;
        },

        finish(finishOptions: FinishRunOptions): Promise<RunRecord> {
            if (finishPromise) {
                return finishPromise;
            }
            finished = true;
            if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = undefined;
            }
            pendingLatestRefresh = false;

            finishPromise = (async (): Promise<RunRecord> => {
                const ended = new Date();
                const endedAt = ended.toISOString();
                const durationMs = Math.max(0, ended.getTime() - startedMs);

                // Drain any in-flight initialization or mid-run flush before writing terminal state.
                await writeChain;
                await closeLogStream();

                let record: RunRecord;
                if (options.kind === 'build') {
                    const opts = finishOptions as FinishBuildOptions;
                    let xcresult = opts.xcresult;
                    if (opts.resultBundlePath) {
                        try {
                            if (!xcresult && opts.status !== 'cancelled') {
                                xcresult = await readBuildResultBundle(opts.resultBundlePath, log);
                            }
                        } finally {
                            await removeTransientResultBundle(opts.resultBundlePath, log);
                        }
                    }
                    const { errors, warnings } = parseBuildDiagnostics(rawLogChunks.join(''), xcresult);
                    record = buildRecord(opts.status, {
                        endedAt,
                        durationMs,
                        exitCode: opts.exitCode,
                        build: {
                            action: options.buildAction ?? 'build',
                            errorCount: errors.length,
                            warningCount: warnings.length,
                            errors,
                            warnings,
                        },
                    });
                } else if (options.kind === 'test') {
                    const opts = finishOptions as FinishTestOptions;
                    let buildErrors: BuildDiagnostic[] | undefined;
                    let buildWarnings: BuildDiagnostic[] | undefined;
                    if (opts.includeBuildDiagnostics) {
                        let xcresult = opts.xcresult;
                        if (opts.resultBundlePath) {
                            try {
                                if (!xcresult && opts.status !== 'cancelled') {
                                    xcresult = await readBuildResultBundle(opts.resultBundlePath, log);
                                }
                            } finally {
                                if (!opts.keepResultBundle) {
                                    await removeTransientResultBundle(opts.resultBundlePath, log);
                                }
                            }
                        }
                        const parsed = parseBuildDiagnostics(rawLogChunks.join(''), xcresult);
                        if (parsed.errors.length > 0) { buildErrors = parsed.errors; }
                        if (parsed.warnings.length > 0) { buildWarnings = parsed.warnings; }
                    } else if (opts.resultBundlePath && !opts.keepResultBundle) {
                        await removeTransientResultBundle(opts.resultBundlePath, log);
                    }
                    record = buildRecord(opts.status, {
                        endedAt,
                        durationMs,
                        exitCode: opts.exitCode,
                        test: {
                            passed: opts.passed,
                            failed: opts.failed,
                            skipped: opts.skipped,
                            failures: opts.failures,
                            tests: opts.tests,
                            ...(buildErrors !== undefined ? { buildErrors } : {}),
                            ...(buildWarnings !== undefined ? { buildWarnings } : {}),
                        },
                    });
                } else {
                    const opts = finishOptions as FinishLaunchOptions;
                    record = buildRecord(opts.status, {
                        endedAt,
                        durationMs,
                        exitCode: opts.exitCode,
                        crashReason: opts.crashReason,
                    });
                }

                rawLogChunks.length = 0;

                try {
                    await fsp.mkdir(runsDir, { recursive: true });
                    await writeJsonAtomic(recordPath, record);
                    await enqueueWorkspaceOp(runsDir, async () => {
                        const index = await updateLatestIndexUnlocked(runsDir, summaryOf(record));
                        activeRunIds.delete(id);
                        await pruneOldRunsUnlocked(runsDir, index);
                    }, lockTimeoutMs);
                } catch (error) {
                    activeRunIds.delete(id);
                    log(`[run-records] could not finalize run ${id}: ${(error as { message?: string }).message || String(error)}`);
                }
                return record;
            })();

            return finishPromise;
        },
    };
}

// ── Launch outcome resolution & lldb-dap observers ───────────────────────────

export interface LaunchOutcomeInput {
    forcedFailed: boolean;
    crashReason?: string;
    dapExitCode?: number;
    userStopped: boolean;
    running: boolean;
    processExitCode?: number;
}

export interface LaunchOutcome {
    status: Exclude<RunStatus, 'running'>;
    exitCode?: number;
    crashReason?: string;
}

function nonZeroExitCode(code: number | undefined): number {
    return code !== undefined && code !== 0 ? code : 1;
}

export function resolveLaunchOutcome(state: LaunchOutcomeInput): LaunchOutcome {
    const { forcedFailed, crashReason, dapExitCode, userStopped, running, processExitCode } = state;
    if (forcedFailed) {
        return {
            status: 'failed',
            exitCode: nonZeroExitCode(dapExitCode ?? processExitCode),
            ...(crashReason !== undefined ? { crashReason } : {}),
        };
    }
    if (crashReason !== undefined) {
        return {
            status: 'failed',
            exitCode: nonZeroExitCode(dapExitCode ?? processExitCode),
            crashReason,
        };
    }
    if (dapExitCode !== undefined) {
        return dapExitCode === 0
            ? { status: 'passed', exitCode: 0 }
            : { status: 'failed', exitCode: dapExitCode };
    }
    if (userStopped) {
        return running
            ? { status: 'passed', exitCode: 0 }
            : { status: 'cancelled' };
    }
    return processExitCode === 0
        ? { status: 'passed', exitCode: 0 }
        : { status: 'failed', exitCode: nonZeroExitCode(processExitCode) };
}

function extractDapFailureReason(msg: { message?: unknown; body?: Record<string, unknown> }): string | undefined {
    const bodyErr = (msg.body as { error?: { format?: unknown } } | undefined)?.error?.format;
    if (typeof msg.message === 'string' && msg.message.trim().length > 0) {
        return msg.message.trim();
    }
    if (typeof bodyErr === 'string' && bodyErr.trim().length > 0) {
        return bodyErr.trim();
    }
    return undefined;
}

export interface DapLaunchObserver {
    readonly hasEnded: boolean;
    onClientMessage(message: unknown): void;
    onAdapterMessage(message: unknown): void;
    markRunning(): void;
    markFailed(reason?: string): void;
    finalize(options?: { cancelled?: boolean }): Promise<RunRecord>;
}

const STARTUP_LAUNCH_COMMANDS = new Set(['launch', 'initialize', 'configurationDone']);
const STARTUP_ATTACH_COMMANDS = new Set(['attach', 'initialize', 'configurationDone']);

/** Observes a macOS `lldb-dap` `launch` session into `session`, excluding LLDB `console` status lines. */
export function createDapLaunchObserver(session: RunRecordSession): DapLaunchObserver {
    let exitCode: number | undefined;
    let stopRequested = false;
    let launchFailed = false;
    let running = false;
    let crashReason: string | undefined;
    let finalPromise: Promise<RunRecord> | undefined;

    const finalize = (options?: { cancelled?: boolean }): Promise<RunRecord> => {
        if (finalPromise) {
            return finalPromise;
        }
        const outcome = resolveLaunchOutcome({
            forcedFailed: launchFailed,
            crashReason,
            dapExitCode: exitCode,
            userStopped: options?.cancelled === true || stopRequested,
            running,
        });
        finalPromise = session.finish(outcome);
        return finalPromise;
    };

    return {
        get hasEnded(): boolean {
            return finalPromise !== undefined;
        },

        markRunning(): void {
            if (!stopRequested) {
                running = true;
            }
        },

        markFailed(reason?: string): void {
            if (stopRequested) {
                return;
            }
            launchFailed = true;
            if (reason) {
                session.appendLog(`lldb-dap launch failed: ${reason}\n`);
            }
        },

        onClientMessage(message: unknown): void {
            if (!message || typeof message !== 'object') {
                return;
            }
            const msg = message as { type?: unknown; command?: unknown };
            if (msg.type === 'request' && (msg.command === 'disconnect' || msg.command === 'terminate')) {
                stopRequested = true;
            }
        },

        onAdapterMessage(message: unknown): void {
            if (!message || typeof message !== 'object') {
                return;
            }
            const msg = message as {
                type?: unknown;
                command?: unknown;
                success?: unknown;
                message?: unknown;
                event?: unknown;
                body?: Record<string, unknown>;
            };
            // A failed startup response triggers VS Code's teardown `disconnect`; record failure unless stop came first.
            if (msg.type === 'response' && typeof msg.command === 'string' && STARTUP_LAUNCH_COMMANDS.has(msg.command)) {
                if (msg.success === false) {
                    if (!stopRequested) {
                        launchFailed = true;
                        const reason = extractDapFailureReason(msg);
                        if (reason) {
                            session.appendLog(`lldb-dap ${msg.command} failed: ${reason}\n`);
                        }
                    }
                } else if (msg.command === 'launch' && msg.success === true) {
                    if (!stopRequested) {
                        running = true;
                    }
                }
                return;
            }
            if (msg.type !== 'event' || typeof msg.event !== 'string') {
                return;
            }
            const body = msg.body;
            if (msg.event === 'process') {
                if (!stopRequested) {
                    running = true;
                }
                const pid = body?.systemProcessId;
                if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
                    session.updateMetadata({ pid });
                }
                return;
            }
            if (msg.event === 'output') {
                const category = body?.category;
                const output = body?.output;
                if ((category === 'stdout' || category === 'stderr') && typeof output === 'string' && output.length > 0) {
                    session.appendLog(output);
                }
                return;
            }
            if (msg.event === 'stopped') {
                if (!stopRequested && crashReason === undefined && body) {
                    const crash = crashStopDescription(body as StoppedEventBody);
                    if (crash) {
                        crashReason = crash;
                        session.updateMetadata({ crashReason });
                    }
                }
                return;
            }
            if (msg.event === 'exited') {
                if (!stopRequested) {
                    const code = body?.exitCode;
                    if (typeof code === 'number' && Number.isSafeInteger(code)) {
                        exitCode = code;
                    }
                }
                return;
            }
            if (msg.event === 'terminated') {
                void finalize();
            }
        },

        finalize,
    };
}

export interface DapAttachEndState {
    userStopped: boolean;
    attachFailed: boolean;
    dapExitCode?: number;
    crashReason?: string;
}

export interface DapAttachObserverCallbacks {
    onUserStop?: () => void;
    onAttachFailed?: (reason?: string) => void;
    onPid?: (pid: number) => void;
    onCrash?: (reason: string) => void;
    onExited?: (exitCode: number) => void;
    onSessionEnd?: (state: DapAttachEndState) => void;
}

export interface DapAttachObserver {
    readonly hasEnded: boolean;
    onClientMessage(message: unknown): void;
    onAdapterMessage(message: unknown): void;
    onStopped(body: StoppedEventBody): void;
    onSessionEnd(options?: { cancelled?: boolean }): void;
}

export function createDapAttachObserver(callbacks: DapAttachObserverCallbacks): DapAttachObserver {
    let userStopped = false;
    let attachFailed = false;
    let crashReason: string | undefined;
    let dapExitCode: number | undefined;
    let ended = false;

    const endSession = (options?: { cancelled?: boolean }): void => {
        if (ended) {
            return;
        }
        ended = true;
        if (options?.cancelled === true && !userStopped) {
            userStopped = true;
            if (!attachFailed) {
                callbacks.onUserStop?.();
            }
        }
        callbacks.onSessionEnd?.({
            userStopped,
            attachFailed,
            ...(dapExitCode !== undefined ? { dapExitCode } : {}),
            ...(crashReason !== undefined ? { crashReason } : {}),
        });
    };

    return {
        get hasEnded(): boolean {
            return ended;
        },

        onClientMessage(message: unknown): void {
            if (!message || typeof message !== 'object') {
                return;
            }
            const msg = message as { type?: unknown; command?: unknown };
            if (msg.type === 'request' && (msg.command === 'disconnect' || msg.command === 'terminate')) {
                if (!userStopped) {
                    userStopped = true;
                    // Suppress onUserStop after a startup failure so teardown disconnect does not mark the run cancelled.
                    if (!attachFailed) {
                        callbacks.onUserStop?.();
                    }
                }
            }
        },

        onAdapterMessage(message: unknown): void {
            if (!message || typeof message !== 'object') {
                return;
            }
            const msg = message as {
                type?: unknown;
                command?: unknown;
                success?: unknown;
                message?: unknown;
                event?: unknown;
                body?: Record<string, unknown>;
            };
            // A failed startup response triggers VS Code's teardown `disconnect`; record failure unless stop came first.
            if (msg.type === 'response' && typeof msg.command === 'string' && STARTUP_ATTACH_COMMANDS.has(msg.command) && msg.success === false) {
                if (!userStopped) {
                    attachFailed = true;
                    callbacks.onAttachFailed?.(extractDapFailureReason(msg));
                }
                return;
            }
            if (msg.type !== 'event' || typeof msg.event !== 'string') {
                return;
            }
            if (msg.event === 'process') {
                const pid = msg.body?.systemProcessId;
                if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
                    callbacks.onPid?.(pid);
                }
                return;
            }
            if (msg.event === 'exited') {
                if (!userStopped) {
                    const code = msg.body?.exitCode;
                    if (typeof code === 'number' && Number.isSafeInteger(code)) {
                        dapExitCode = code;
                        callbacks.onExited?.(code);
                    }
                }
                return;
            }
            if (msg.event === 'terminated') {
                endSession();
            }
        },

        onStopped(body: StoppedEventBody): void {
            if (userStopped || crashReason !== undefined) {
                return;
            }
            const crash = crashStopDescription(body);
            if (crash) {
                crashReason = crash;
                callbacks.onCrash?.(crash);
            }
        },

        onSessionEnd: endSession,
    };
}
