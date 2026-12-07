// No vscode import: scripts/failure-context-check.js runs this in plain Node.
import { readLatestRunsIndex, readRunRecord } from './runRecords';
import type {
    BuildDiagnostic,
    LatestRunsIndex,
    RunRecord,
    RunSummary,
} from './runRecords';

export const MAX_FAILURE_CONTEXT_BYTES = 8 * 1024;
export const MAX_DIAGNOSTIC_ITEMS = 25;
export const MAX_FALLBACK_WARNINGS = 5;
export const MAX_LAUNCH_TAIL_LINES_IN_CONTEXT = 40;

export type ContextReason = 'failure' | 'latest';

export interface ContextSelection {
    summary: RunSummary;
    reason: ContextReason;
}

export interface SelectedRunContext {
    record: RunRecord;
    reason: ContextReason;
}

export interface FormatFailureContextOptions {
    reason?: ContextReason;
    maxBytes?: number;
}

export function selectRunForContext(index: LatestRunsIndex | undefined): ContextSelection | undefined {
    if (!index || !index.latest) {
        return undefined;
    }
    if (index.latest.status === 'failed' || index.latest.crashReason !== undefined) {
        return { summary: index.latest, reason: 'failure' };
    }
    const pausedLaunch = index.byKind?.launch;
    const activePausedCrash = pausedLaunch !== undefined
        && pausedLaunch.status === 'running'
        && pausedLaunch.crashReason !== undefined
        ? pausedLaunch
        : undefined;
    let unresolvedFailure: RunSummary | undefined;
    if (index.lastFailure) {
        const latestSameKind = index.byKind?.[index.lastFailure.kind];
        const resolvedByNewerPass = latestSameKind !== undefined
            && latestSameKind.status === 'passed'
            && latestSameKind.id > index.lastFailure.id;
        if (!resolvedByNewerPass) {
            unresolvedFailure = index.lastFailure;
        }
    }
    if (activePausedCrash && (!unresolvedFailure || activePausedCrash.id > unresolvedFailure.id)) {
        return { summary: activePausedCrash, reason: 'failure' };
    }
    if (unresolvedFailure) {
        return { summary: unresolvedFailure, reason: 'failure' };
    }
    return { summary: index.latest, reason: 'latest' };
}

export async function readSelectedRunForContext(
    workspacePath: string,
    baseOverride?: string
): Promise<SelectedRunContext | undefined> {
    const index = await readLatestRunsIndex(workspacePath, baseOverride);
    const selected = selectRunForContext(index);
    if (!index || !selected) {
        return undefined;
    }
    const record = await readRunRecord(selected.summary.recordPath);
    if (record) {
        return { record, reason: selected.reason };
    }
    if (selected.summary.id !== index.latest.id) {
        const fallback = await readRunRecord(index.latest.recordPath);
        if (fallback) {
            return {
                record: fallback,
                reason: (index.latest.status === 'failed' || index.latest.crashReason !== undefined) ? 'failure' : 'latest',
            };
        }
    }
    return undefined;
}

function sanitizeInline(value: string): string {
    return value.replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeInlineCode(value: string): string {
    const cleaned = sanitizeInline(value);
    const runs = cleaned.match(/`+/g);
    const maxRun = runs ? Math.max(...runs.map((run) => run.length)) : 0;
    const fence = '`'.repeat(maxRun + 1);
    const pad = cleaned.startsWith('`') || cleaned.endsWith('`') ? ' ' : '';
    return `${fence}${pad}${cleaned}${pad}${fence}`;
}

function chooseCodeFence(lines: ReadonlyArray<string>): string {
    let maxRun = 2;
    for (const line of lines) {
        const matches = line.match(/`+/g);
        if (matches) {
            for (const run of matches) {
                if (run.length > maxRun) {
                    maxRun = run.length;
                }
            }
        }
    }
    return '`'.repeat(maxRun + 1);
}

function formatDiagnosticLocation(file?: string, line?: number, column?: number): string | undefined {
    if (!file) {
        return undefined;
    }
    const cleanFile = sanitizeInline(file);
    if (line !== undefined) {
        return column !== undefined ? `${cleanFile}:${line}:${column}` : `${cleanFile}:${line}`;
    }
    return cleanFile;
}

function formatDiagnosticLines(
    diagnostics: ReadonlyArray<BuildDiagnostic>,
    limit: number,
    totalCount: number,
    noun: 'error' | 'warning',
    recordPath: string
): string[] {
    const out: string[] = [];
    const shown = diagnostics.slice(0, limit);
    for (const diag of shown) {
        const loc = formatDiagnosticLocation(diag.file, diag.line, diag.column);
        const locPart = loc ? sanitizeInlineCode(loc) : '(no location)';
        const targetPart = diag.targetName ? ` [${sanitizeInline(diag.targetName)}]` : '';
        out.push(`- ${locPart}${targetPart}: ${sanitizeInline(diag.message)}`);
        if (diag.notes) {
            for (const note of diag.notes) {
                const noteLoc = formatDiagnosticLocation(note.file, note.line);
                const notePrefix = noteLoc ? `note (${sanitizeInlineCode(noteLoc)})` : 'note';
                out.push(`  - ${notePrefix}: ${sanitizeInline(note.message)}`);
            }
        }
    }
    const remaining = Math.max(diagnostics.length, totalCount) - shown.length;
    if (remaining > 0) {
        out.push(`- ... and ${remaining} more ${noun}(s) — see ${sanitizeInlineCode(recordPath)}`);
    }
    return out;
}

function kindHeadingLabel(record: RunRecord): string {
    if (record.kind === 'build') {
        return `Build (${sanitizeInline(record.build.action)})`;
    }
    if (record.kind === 'test') {
        return 'Tests';
    }
    return 'App Launch';
}

function clipUtf8Bytes(text: string, maxBytes: number): string {
    if (maxBytes <= 0) {
        return '';
    }
    const buf = Buffer.from(text, 'utf8');
    if (buf.length <= maxBytes) {
        return text;
    }
    let end = maxBytes;
    while (end > 0 && (buf[end] & 0xC0) === 0x80) {
        end -= 1;
    }
    return buf.subarray(0, end).toString('utf8');
}

interface FenceSpan {
    fence: string;
    openByteStart: number;
    openLineEnd: number;
    closeLineStart: number;
    closeByteEnd: number;
}

function enforceMaxBytes(text: string, maxBytes: number, record: RunRecord, fenceSpan?: FenceSpan): string {
    if (maxBytes <= 0) {
        return '';
    }
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
        return text;
    }

    const fullFooter = `\n... (truncated to ${maxBytes} bytes; see full record at ${sanitizeInlineCode(record.recordPath)} and log at ${sanitizeInlineCode(record.logPath)})`;
    const shortFooter = '\n... (truncated)';

    const tryWithFooter = (footer: string): string | undefined => {
        const footerBytes = Buffer.byteLength(footer, 'utf8');
        if (footerBytes >= maxBytes) {
            return undefined;
        }
        const closeSuffix = fenceSpan ? `\n${fenceSpan.fence}` : '';
        const closeBytes = Buffer.byteLength(closeSuffix, 'utf8');

        let budget = maxBytes - footerBytes;
        const insideFence = (cutLen: number): boolean =>
            fenceSpan !== undefined && cutLen >= fenceSpan.openLineEnd && cutLen < fenceSpan.closeByteEnd;

        if (fenceSpan && budget > fenceSpan.openByteStart && budget < fenceSpan.closeByteEnd) {
            if (budget < fenceSpan.openLineEnd) {
                // Don't cut through the opening fence line itself; stop right before it.
                budget = fenceSpan.openByteStart;
            } else {
                if (budget <= closeBytes) {
                    return undefined;
                }
                budget -= closeBytes;
                if (budget > fenceSpan.openByteStart && budget < fenceSpan.openLineEnd) {
                    budget = fenceSpan.openByteStart;
                }
            }
        }

        let prefix = clipUtf8Bytes(text, budget);
        const lastNewline = prefix.lastIndexOf('\n');
        if (lastNewline > 0 && lastNewline >= Math.floor(prefix.length / 2)) {
            prefix = prefix.slice(0, lastNewline);
        }
        let prefixBytes = Buffer.byteLength(prefix, 'utf8');
        if (fenceSpan) {
            if (prefixBytes > fenceSpan.openByteStart && prefixBytes < fenceSpan.openLineEnd) {
                prefix = clipUtf8Bytes(text, fenceSpan.openByteStart).replace(/\n$/, '');
                prefixBytes = Buffer.byteLength(prefix, 'utf8');
            } else if (prefixBytes > fenceSpan.closeLineStart && prefixBytes < fenceSpan.closeByteEnd) {
                prefix = clipUtf8Bytes(text, fenceSpan.closeLineStart);
                prefixBytes = Buffer.byteLength(prefix, 'utf8');
            }
        }
        const suffix = insideFence(prefixBytes) ? `${closeSuffix}${footer}` : footer;
        return `${prefix}${suffix}`;
    };

    const withFull = tryWithFooter(fullFooter);
    if (withFull !== undefined && Buffer.byteLength(withFull, 'utf8') <= maxBytes) {
        return withFull;
    }
    const withShort = tryWithFooter(shortFooter);
    if (withShort !== undefined && Buffer.byteLength(withShort, 'utf8') <= maxBytes) {
        return withShort;
    }
    return clipUtf8Bytes(text, maxBytes);
}

export function formatFailureContext(record: RunRecord, options?: FormatFailureContextOptions): string {
    const isLaunchCrash = record.kind === 'launch' && record.launch.crashReason !== undefined;
    const reason: ContextReason = options?.reason ?? (record.status === 'failed' || isLaunchCrash ? 'failure' : 'latest');
    const maxBytes = options?.maxBytes ?? MAX_FAILURE_CONTEXT_BYTES;
    if (maxBytes <= 0) {
        return '';
    }

    const label = reason === 'failure' ? 'Failure' : 'Latest run';
    const lines: string[] = [
        `## VSXcode ${label} — ${kindHeadingLabel(record)}`,
        '',
        `- Project: ${sanitizeInlineCode(record.projectFile)} | Scheme: ${sanitizeInlineCode(record.schemeName)} | Target: ${sanitizeInlineCode(record.targetName)} | Configuration: ${sanitizeInlineCode(record.configuration)}`,
    ];

    const destName = sanitizeInline(record.destination.name || record.destination.type);
    const destDetails = record.destination.udid
        ? `${record.destination.type}, ${sanitizeInline(record.destination.udid)}`
        : record.destination.type;
    lines.push(`- Destination: ${destName} (${destDetails})`);

    const envParts: string[] = [];
    if (record.bundleId) {
        envParts.push(`Bundle ID: ${sanitizeInlineCode(record.bundleId)}${record.devBundleId ? ' (dev)' : ''}`);
    }
    if (record.xcodeVersion) {
        envParts.push(`Xcode: ${sanitizeInline(record.xcodeVersion)}`);
    }
    if (envParts.length > 0) {
        lines.push(`- ${envParts.join(' | ')}`);
    }

    const runParts: string[] = [`kind=${record.kind}`, `status=${record.status}`];
    if (record.exitCode !== undefined) {
        runParts.push(`exitCode=${record.exitCode}`);
    }
    if (record.durationMs !== undefined) {
        runParts.push(`duration=${record.durationMs}ms`);
    }
    if (record.endedAt) {
        runParts.push(`endedAt=${sanitizeInline(record.endedAt)}`);
    } else {
        runParts.push(`startedAt=${sanitizeInline(record.startedAt)}`);
    }
    lines.push(`- Run: ${runParts.join(' | ')}`);
    lines.push(`- Record: ${sanitizeInlineCode(record.recordPath)}`);
    lines.push(`- Full log: ${sanitizeInlineCode(record.logPath)}${record.truncated ? ' (truncated at 10 MB)' : ''}`);
    lines.push('');

    let fenceSpan: FenceSpan | undefined;

    if (record.kind === 'build') {
        const { errorCount, warningCount, errors, warnings } = record.build;
        lines.push(`### Build diagnostics (${errorCount} error(s), ${warningCount} warning(s))`);
        if (errors.length > 0) {
            lines.push(...formatDiagnosticLines(errors, MAX_DIAGNOSTIC_ITEMS, errorCount, 'error', record.recordPath));
        } else if (errorCount === 0 && warnings.length > 0) {
            lines.push(...formatDiagnosticLines(warnings, MAX_FALLBACK_WARNINGS, warningCount, 'warning', record.recordPath));
            if (record.status === 'failed') {
                lines.push(`- No structured compiler diagnostics extracted — check full log at ${sanitizeInlineCode(record.logPath)}`);
            }
        } else if (record.status === 'failed') {
            lines.push(`- No structured compiler diagnostics extracted — check full log at ${sanitizeInlineCode(record.logPath)}`);
        } else if (record.status === 'running') {
            lines.push('- Build is currently running.');
        } else {
            lines.push('- No build errors or warnings.');
        }
    } else if (record.kind === 'test') {
        const { passed, failed, skipped, failures, buildErrors, buildWarnings } = record.test;
        lines.push(`### Test results (${passed} passed, ${failed} failed, ${skipped} skipped)`);
        if (failures.length > 0) {
            const shown = failures.slice(0, MAX_DIAGNOSTIC_ITEMS);
            for (const failure of shown) {
                const dur = failure.durationMs !== undefined ? ` (${failure.durationMs}ms)` : '';
                lines.push(`- ${sanitizeInlineCode(failure.id)}${dur}`);
                for (const msg of failure.messages) {
                    const loc = formatDiagnosticLocation(msg.file, msg.line);
                    const locPrefix = loc ? `${sanitizeInlineCode(loc)}: ` : '';
                    lines.push(`  - ${locPrefix}${sanitizeInline(msg.text)}`);
                }
            }
            const remaining = failures.length - shown.length;
            if (remaining > 0) {
                lines.push(`- ... and ${remaining} more failing test(s) — see ${sanitizeInlineCode(record.recordPath)}`);
            }
        }
        if (buildErrors && buildErrors.length > 0) {
            if (failures.length > 0) {
                lines.push('');
            }
            lines.push(`### Build errors during test run (${buildErrors.length})`);
            lines.push(...formatDiagnosticLines(buildErrors, MAX_DIAGNOSTIC_ITEMS, buildErrors.length, 'error', record.recordPath));
        } else if (failures.length === 0) {
            if (buildWarnings && buildWarnings.length > 0) {
                lines.push(`### Build warnings during test run (${buildWarnings.length})`);
                lines.push(...formatDiagnosticLines(buildWarnings, MAX_FALLBACK_WARNINGS, buildWarnings.length, 'warning', record.recordPath));
            }
            if (record.status === 'failed') {
                lines.push(`- No structured test failures extracted — check full log at ${sanitizeInlineCode(record.logPath)}`);
            } else if (record.status === 'running') {
                lines.push('- Test run is currently running.');
            } else if (record.status === 'cancelled') {
                lines.push('- Test run was cancelled.');
            } else if (!buildWarnings || buildWarnings.length === 0) {
                lines.push('- All recorded tests passed.');
            }
        }
    } else {
        const { pid, crashReason, logLineCount, tailLines } = record.launch;
        lines.push('### App launch');
        if (crashReason) {
            lines.push(`- Crash: ${sanitizeInline(crashReason)}`);
        }
        const launchParts: string[] = [];
        if (record.bundleId) {
            launchParts.push(`Bundle ID: ${sanitizeInlineCode(record.bundleId)}`);
        }
        if (pid !== undefined) {
            launchParts.push(`PID: ${pid}`);
        }
        if (record.exitCode !== undefined) {
            launchParts.push(`Exit code: ${record.exitCode}`);
        }
        launchParts.push(`Lines captured: ${logLineCount}`);
        lines.push(`- ${launchParts.join(' | ')}`);

        const shownLines = tailLines.slice(-MAX_LAUNCH_TAIL_LINES_IN_CONTEXT);
        if (shownLines.length > 0) {
            if (logLineCount > shownLines.length || record.truncated) {
                lines.push(`- Showing last ${shownLines.length} of ${logLineCount} line(s) — full log at ${sanitizeInlineCode(record.logPath)}`);
            }
            const fence = chooseCodeFence(shownLines);
            const beforeFence = `${lines.join('\n')}\n`;
            const openByteStart = Buffer.byteLength(beforeFence, 'utf8');
            lines.push(fence);
            const openLineEnd = Buffer.byteLength(`${lines.join('\n')}\n`, 'utf8');
            lines.push(...shownLines);
            const closeLineStart = Buffer.byteLength(lines.join('\n'), 'utf8');
            lines.push(fence);
            const closeByteEnd = Buffer.byteLength(lines.join('\n'), 'utf8');
            fenceSpan = { fence, openByteStart, openLineEnd, closeLineStart, closeByteEnd };
        } else {
            lines.push('- No app console output captured yet.');
        }
    }

    const fullText = lines.join('\n');
    return enforceMaxBytes(fullText, maxBytes, record, fenceSpan);
}
