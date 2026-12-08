// Pure-Node LSP pull-diagnostics runner with per-URI transient didOpen/didClose serialization (zero vscode imports).
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { resolveRealPath } from './projectOps';
import { toolError } from './tools';
import type {
    DiagnosticNoteEntry,
    DiagnosticsResult,
    FileDiagnosticEntry,
    FileDiagnosticsReport,
    StaleDependentWarning
} from './tools';

export interface LspPosition {
    line: number;
    character: number;
}

export interface LspLocation {
    uri: string;
    range: { start: LspPosition; end?: LspPosition };
}

export interface LspRelatedInformation {
    location: LspLocation;
    message: string;
}

export interface LspDiagnosticItem {
    range: { start: LspPosition; end?: LspPosition };
    severity?: number;
    message: string;
    relatedInformation?: LspRelatedInformation[];
}

export type LspDocumentDiagnosticReport =
    | { kind: 'full'; items: LspDiagnosticItem[] }
    | { kind: 'unchanged'; resultId?: string }
    | { items?: LspDiagnosticItem[] }
    | null
    | undefined;

export interface LspOpenDocumentInfo {
    fsPath: string;
    uri: string;
    isDirty: boolean;
}

export interface LspDiagnosticsAdapter {
    isServing(): boolean;
    /** Open VS Code text documents (`scheme === 'file'`). */
    openDocuments(): readonly LspOpenDocumentInfo[];
    /** Converts an fsPath in workspace-folder space to the protocol URI SourceKit-LSP expects. */
    filePathToUri(fsPath: string): string;
    /** Map from file path (possibly pre-lowercased by pathKey or un-resolved) to owning target name. */
    keeperOf(): ReadonlyMap<string, string>;
    /** Map from target name to its direct project dependency target names. */
    graphDependencies(): ReadonlyMap<string, readonly string[]>;
    didOpen(uri: string, text: string): Promise<void> | void;
    didClose(uri: string): Promise<void> | void;
    pullDiagnostics(uri: string, signal?: AbortSignal): Promise<LspDocumentDiagnosticReport>;
}

function canonicalKey(filePath: string): string {
    const resolved = path.resolve(filePath);
    const nfc = process.platform === 'darwin' ? resolved.normalize('NFC') : resolved;
    return process.platform === 'darwin' ? nfc.toLowerCase() : nfc;
}

function normalizeRealKey(filePath: string): string {
    try {
        return canonicalKey(resolveRealPath(filePath));
    } catch {
        return canonicalKey(filePath);
    }
}

function isWithinRoot(realRoot: string, realTarget: string): boolean {
    const r = canonicalKey(realRoot);
    const t = canonicalKey(realTarget);
    return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function toPosixRel(realRoot: string, realTarget: string): string {
    const rootNorm = process.platform === 'darwin' ? realRoot.normalize('NFC') : realRoot;
    const targetNorm = process.platform === 'darwin' ? realTarget.normalize('NFC') : realTarget;
    return path.relative(rootNorm, targetNorm).split(path.sep).join('/');
}

function mapSeverity(lspSeverity: number | undefined): 'error' | 'warning' | 'note' {
    if (lspSeverity === 1) { return 'error'; }
    if (lspSeverity === 2) { return 'warning'; }
    return 'note';
}

function uriToRelPath(uri: string, realRoot: string): string | undefined {
    try {
        if (!uri.startsWith('file:')) {
            return undefined;
        }
        const fsPath = fileURLToPath(uri);
        const real = resolveRealPath(fsPath);
        if (isWithinRoot(realRoot, real)) {
            return toPosixRel(realRoot, real);
        }
        return fsPath;
    } catch {
        return undefined;
    }
}

function mapLspItems(
    report: LspDocumentDiagnosticReport,
    realRoot: string
): FileDiagnosticEntry[] {
    if (!report || typeof report !== 'object') {
        return [];
    }
    if ('kind' in report && report.kind === 'unchanged') {
        return [];
    }
    const items = Array.isArray(report.items) ? report.items : [];
    return items.map((item): FileDiagnosticEntry => {
        const line = (item.range?.start?.line ?? 0) + 1;
        const column = (item.range?.start?.character ?? 0) + 1;
        const notes: DiagnosticNoteEntry[] = [];
        if (Array.isArray(item.relatedInformation)) {
            for (const info of item.relatedInformation) {
                const file = info.location?.uri ? uriToRelPath(info.location.uri, realRoot) : undefined;
                const noteLine = info.location?.range?.start?.line !== undefined
                    ? info.location.range.start.line + 1
                    : undefined;
                notes.push({
                    ...(file !== undefined ? { file } : {}),
                    ...(noteLine !== undefined ? { line: noteLine } : {}),
                    message: info.message
                });
            }
        }
        return {
            severity: mapSeverity(item.severity),
            line,
            column,
            message: item.message,
            notes
        };
    });
}

export function computeLspStaleDependents(
    graphDependencies: ReadonlyMap<string, readonly string[]>,
    checkedTargetNames: ReadonlySet<string>
): StaleDependentWarning[] {
    const reverse = new Map<string, Set<string>>();
    for (const [target, deps] of graphDependencies) {
        for (const dep of deps) {
            let set = reverse.get(dep);
            if (!set) {
                set = new Set<string>();
                reverse.set(dep, set);
            }
            set.add(target);
        }
    }

    const warnings: StaleDependentWarning[] = [];
    const seen = new Set<string>();
    for (const sourceTarget of checkedTargetNames) {
        const visited = new Set<string>([sourceTarget]);
        const queue: string[] = [sourceTarget];
        while (queue.length > 0) {
            const current = queue.shift()!;
            for (const dependent of reverse.get(current) ?? []) {
                if (visited.has(dependent)) { continue; }
                visited.add(dependent);
                queue.push(dependent);
                const key = `${dependent}->${sourceTarget}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    warnings.push({
                        target: dependent,
                        dependsOn: sourceTarget,
                        reason: `Target "${dependent}" depends on "${sourceTarget}"; run build to verify cross-target API changes against rebuilt modules.`
                    });
                }
            }
        }
    }

    warnings.sort((a, b) => a.target.localeCompare(b.target) || a.dependsOn.localeCompare(b.dependsOn));
    return warnings;
}

/** Serializes per-URI operations so concurrent transient didOpen/didClose cycles never interleave. */
export function createUriSerializer(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
    const chains = new Map<string, Promise<void>>();
    return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
        const previous = chains.get(key) ?? Promise.resolve();
        let release!: () => void;
        const next = new Promise<void>((resolve) => { release = resolve; });
        const tail = previous.then(() => next);
        chains.set(key, tail);
        await previous;
        try {
            return await fn();
        } finally {
            release();
            if (chains.get(key) === tail) {
                chains.delete(key);
            }
        }
    };
}

/** Returns `undefined` when the server is unavailable or crashes mid-pull (distinct from an error result). */
export async function runLspDiagnostics(
    workspaceFolderPath: string,
    filePaths: readonly string[],
    adapter: LspDiagnosticsAdapter,
    serializeUri: <T>(key: string, fn: () => Promise<T>) => Promise<T>,
    signal?: AbortSignal
): Promise<DiagnosticsResult | undefined> {
    if (!adapter.isServing()) {
        return undefined;
    }
    if (filePaths.length === 0) {
        return toolError('INVALID_ARGUMENTS', 'diagnostics requires a non-empty "files" string array');
    }

    const realRoot = resolveRealPath(workspaceFolderPath);

    // Build real-path-normalized lookup for keeperOf (handling macOS /var <-> /private/var and pre-lowercased pathKey).
    const keeperByRealKey = new Map<string, string>();
    for (const [rawKey, targetName] of adapter.keeperOf()) {
        keeperByRealKey.set(canonicalKey(rawKey), targetName);
        keeperByRealKey.set(normalizeRealKey(rawKey), targetName);
    }

    const findOpenDoc = (realFileKey: string): LspOpenDocumentInfo | undefined => {
        for (const doc of adapter.openDocuments()) {
            if (normalizeRealKey(doc.fsPath) === realFileKey) {
                return doc;
            }
        }
        return undefined;
    };

    const validated: Array<{ realPath: string; realKey: string; relPath: string; openAtStart?: LspOpenDocumentInfo }> = [];
    for (const raw of filePaths) {
        const abs = path.isAbsolute(raw) ? raw : path.join(realRoot, raw);
        let real: string;
        try {
            real = resolveRealPath(abs);
        } catch (error) {
            return toolError('WORKSPACE_ESCAPE', (error as Error).message);
        }
        if (!isWithinRoot(realRoot, real)) {
            return toolError('WORKSPACE_ESCAPE', `File "${raw}" resolves outside workspace (${realRoot})`);
        }
        const realKey = canonicalKey(real);
        const openDoc = findOpenDoc(realKey);
        if (!openDoc) {
            let stat: fs.Stats;
            try {
                stat = await fsp.stat(real);
            } catch {
                return toolError('FILE_NOT_FOUND', `File not found on disk: ${raw}`);
            }
            if (!stat.isFile()) {
                return toolError('FILE_NOT_FOUND', `Path is not a file: ${raw}`);
            }
        }
        validated.push({
            realPath: real,
            realKey,
            relPath: toPosixRel(realRoot, real),
            openAtStart: openDoc
        });
    }

    const reports: FileDiagnosticsReport[] = [];
    const checkedTargets = new Set<string>();

    for (const entry of validated) {
        if (signal?.aborted) {
            return toolError('CANCELLED', 'Diagnostics request was cancelled');
        }
        if (!adapter.isServing()) {
            return undefined;
        }

        const ownerTarget = keeperByRealKey.get(entry.realKey) ?? null;
        if (ownerTarget === null) {
            const openDoc = findOpenDoc(entry.realKey);
            reports.push({
                path: entry.relPath,
                target: null,
                unsavedBuffer: openDoc?.isDirty === true,
                diagnostics: [],
                warning: 'File does not belong to any build target'
            });
            continue;
        }
        checkedTargets.add(ownerTarget);

        const pulled = await serializeUri(entry.realKey, async (): Promise<
            | { ok: true; report: FileDiagnosticsReport }
            | { ok: false; reason: 'cancelled' | 'stopped' }
        > => {
            if (signal?.aborted) {
                return { ok: false, reason: 'cancelled' };
            }
            if (!adapter.isServing()) {
                return { ok: false, reason: 'stopped' };
            }

            const currentlyOpen = findOpenDoc(entry.realKey);
            if (currentlyOpen) {
                try {
                    const lspReport = await adapter.pullDiagnostics(currentlyOpen.uri, signal);
                    if (signal?.aborted) { return { ok: false, reason: 'cancelled' }; }
                    return {
                        ok: true,
                        report: {
                            path: entry.relPath,
                            target: ownerTarget,
                            unsavedBuffer: currentlyOpen.isDirty,
                            diagnostics: mapLspItems(lspReport, realRoot)
                        }
                    };
                } catch {
                    if (signal?.aborted) { return { ok: false, reason: 'cancelled' }; }
                    return { ok: false, reason: 'stopped' };
                }
            }

            // Unopened file: compute URI in workspace-folder space so SourceKit-LSP matches its registered root.
            const workspaceSpacePath = path.join(workspaceFolderPath, ...entry.relPath.split('/'));
            const uri = adapter.filePathToUri(workspaceSpacePath);
            let text: string;
            try {
                text = await fsp.readFile(entry.realPath, 'utf8');
            } catch {
                return { ok: false, reason: 'stopped' };
            }

            // Re-check after awaiting disk read in case the user opened the tab before we send didOpen.
            const openedDuringRead = findOpenDoc(entry.realKey);
            if (openedDuringRead) {
                try {
                    const lspReport = await adapter.pullDiagnostics(openedDuringRead.uri, signal);
                    if (signal?.aborted) { return { ok: false, reason: 'cancelled' }; }
                    return {
                        ok: true,
                        report: {
                            path: entry.relPath,
                            target: ownerTarget,
                            unsavedBuffer: openedDuringRead.isDirty,
                            diagnostics: mapLspItems(lspReport, realRoot)
                        }
                    };
                } catch {
                    if (signal?.aborted) { return { ok: false, reason: 'cancelled' }; }
                    return { ok: false, reason: 'stopped' };
                }
            }

            let openedTransiently = false;
            try {
                await adapter.didOpen(uri, text);
                openedTransiently = true;
                const lspReport = await adapter.pullDiagnostics(uri, signal);
                if (signal?.aborted) { return { ok: false, reason: 'cancelled' }; }
                return {
                    ok: true,
                    report: {
                        path: entry.relPath,
                        target: ownerTarget,
                        unsavedBuffer: false,
                        diagnostics: mapLspItems(lspReport, realRoot)
                    }
                };
            } catch {
                if (signal?.aborted) { return { ok: false, reason: 'cancelled' }; }
                return { ok: false, reason: 'stopped' };
            } finally {
                // Skip didClose if the user opened this file in VS Code while our transient pull was in flight.
                if (openedTransiently && adapter.isServing() && !findOpenDoc(entry.realKey)) {
                    try {
                        await adapter.didClose(uri);
                    } catch {
                        // Server may have exited during close; ignore.
                    }
                }
            }
        });

        if (!pulled.ok) {
            if (pulled.reason === 'cancelled') {
                return toolError('CANCELLED', 'Diagnostics request was cancelled');
            }
            return undefined;
        }
        reports.push(pulled.report);
    }

    const staleDependents = computeLspStaleDependents(adapter.graphDependencies(), checkedTargets);
    return {
        ok: true,
        engine: 'sourcekit-lsp',
        files: reports,
        staleDependents,
        warnings: []
    };
}
