// Pure-Node headless implementation of all 10 VSXcode MCP tools + vsxcode/sync (zero vscode imports).
import { execFile as execFileCallback, spawn } from 'child_process';
import type { ExecFileOptionsWithStringEncoding } from 'child_process';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { promisify } from 'util';

import { buildGraph } from '../buildServer/buildGraph';
import type { BuildGraphTarget } from '../buildServer/buildGraph';
import { runBackgroundBuild } from '../buildServer/prepare';
import { buildCommandLine, testingViewCommandLine } from '../generators/buildTasks';
import { getBuildSettingsForTarget, getProjectBuildSettings, platformsSupported, projectConfigurationNames } from '../parsers/buildSettings';
import { readProject } from '../parsers/projectIndex';
import { readSchemeFiles } from '../parsers/schemes';
import { isTestTarget, parseNativeTargets } from '../parsers/targets';
import type { BuildTaskConfig, DestinationType } from '../types/interfaces';
import { workspaceKey, writeWorkspaceMarker } from '../utils/coreDataCodegen';
import {
    configurationForProject,
    DEFAULT_BUILD_CONFIGURATION,
    derivedDataPathForScheme,
    derivedDataWorkspacePath,
    editorProductsRoot,
    indexPathForWorkspace,
    productDirForDestination
} from '../utils/destination';
import { projectBundleNames, resolveProjectFile } from '../utils/projectFile';
import { resolveProductName } from '../utils/productName';
import {
    formatXcodeVersion,
    readLatestRunsIndex,
    removeTransientResultBundle,
    runDestinationFromConfig,
    startRun,
    tryCreateTransientResultBundlePath
} from '../utils/runRecords';
import type { BuildRunRecord, TestRunRecord } from '../utils/runRecords';
import { listAvailableSimulators, listPhysicalDevices } from '../utils/simulator';
import { ResultStreamReader, RunResults } from '../utils/testResultStream';
import { consoleTestId, countTree, scanTestFiles, scanTestSources } from '../utils/testTree';
import type { TestNode } from '../utils/testTree';
import { detectXcodeToolchain, resultStreamMeasured } from '../utils/xcodeToolchain';
import type { XcodeToolchain } from '../utils/xcodeToolchain';
import { resolveEffectiveFormatConfigPath } from './formatConfig';
import {
    addProjectFiles,
    inspectProject,
    resolveRealPath,
    setProjectBuildSetting,
    syncProjectFiles,
    validateProject,
    whichTargets
} from './projectOps';
import type { ProjectSyncResult } from './projectOps';
import { toolError } from './tools';
import type {
    AgentToolBackend,
    AgentToolErrorResult,
    AgentToolName,
    AgentToolResult,
    BuildToolResult,
    DiagnosticsResult,
    FileDiagnosticEntry,
    FileDiagnosticsReport,
    StaleDependentWarning,
    StatusResult,
    SyncRpcParams,
    TestListResult,
    TestRunToolResult
} from './tools';

const execFile = promisify(execFileCallback) as (
    file: string,
    args?: ReadonlyArray<string>,
    options?: ExecFileOptionsWithStringEncoding
) => Promise<{ stdout: string; stderr: string }>;

const STREAM_POLL_MS = 100;
const FRONTEND_DIAG_LINE = /^(.+?):(\d+)(?::(\d+))?:\s+(error|warning|note):\s+(.+)$/;

export interface HeadlessCoreOptions {
    /** Override `~/Library/Developer/VSCode/Runs`. */
    runsBaseDir?: string;
    /** Override `~/Library/Developer/VSCode/DerivedData`. */
    derivedDataBaseDir?: string;
    /** Override `~/Library/Developer/VSCode/Index`. */
    indexBaseDir?: string;
    /** Override `~/Library/Developer/VSCode/Format`. */
    formatBaseDir?: string;
    /** Optional workspace path used to key `Index/`, `DerivedData/`, and `Runs/` storage trees (defaults to canonical realPath). */
    storageWorkspacePath?: string;
    toolchain?: XcodeToolchain;
    logger?: (message: string) => void;
}

function canonicalPath(filePath: string): string {
    const normalized = path.resolve(filePath);
    return process.platform === 'darwin' ? normalized.normalize('NFC') : normalized;
}

function canonicalKey(filePath: string): string {
    const c = canonicalPath(filePath);
    return process.platform === 'darwin' ? c.toLowerCase() : c;
}

function tryRealPath(filePath: string): string {
    try {
        return canonicalPath(resolveRealPath(filePath));
    } catch {
        return canonicalPath(filePath);
    }
}

function normalizeRealKey(filePath: string): string {
    return canonicalKey(tryRealPath(filePath));
}

function isWithinRoot(root: string, target: string): boolean {
    const cRoot = canonicalKey(root);
    const cTarget = canonicalKey(target);
    return cTarget === cRoot || cTarget.startsWith(cRoot.endsWith(path.sep) ? cRoot : cRoot + path.sep);
}

function toPosixRel(root: string, target: string): string {
    const cRoot = canonicalPath(root);
    const cTarget = canonicalPath(target);
    if (process.platform === 'darwin') {
        const lRoot = cRoot.toLowerCase();
        const lTarget = cTarget.toLowerCase();
        if (lTarget === lRoot) {
            return '';
        }
        const prefix = lRoot.endsWith(path.sep) ? lRoot : lRoot + path.sep;
        if (lTarget.startsWith(prefix)) {
            return cTarget.slice(prefix.length).split(path.sep).join('/');
        }
    }
    return path.relative(cRoot, cTarget).split(path.sep).join('/');
}

function hostArchitecture(): string {
    return os.arch() === 'x64' ? 'x86_64' : 'arm64';
}

export function resolveSwiftFormatConfigPath(workspacePath: string, formatBaseDir?: string): string | null {
    return resolveEffectiveFormatConfigPath(workspacePath, formatBaseDir);
}

/** Returns true if the implicit module cache contains at least one `.pcm` within depth 2. */
export function isImplicitModuleCacheWarm(moduleCachePath: string): boolean {
    const walk = (dir: string, depth: number): boolean => {
        if (depth > 2) { return false; }
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return false;
        }
        for (const entry of entries) {
            if (entry.isFile() && entry.name.endsWith('.pcm')) {
                return true;
            }
            if (entry.isDirectory() && depth < 2 && walk(path.join(dir, entry.name), depth + 1)) {
                return true;
            }
        }
        return false;
    };
    return walk(moduleCachePath, 0);
}

/** Finds newest artifact `mtimeMs` under a products dir (depth <= 5, following macOS framework `Modules` symlinks). */
export function newestProductMtimeMs(productsDir: string): number {
    let newest = -1;
    const visited = new Set<string>();
    const walk = (dir: string, depth: number): void => {
        let realDir: string;
        try {
            realDir = fs.realpathSync(dir);
        } catch {
            return;
        }
        if (visited.has(realDir)) { return; }
        visited.add(realDir);

        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.name.startsWith('.')) { continue; }
            const full = path.join(dir, entry.name);
            let stat: fs.Stats;
            try {
                stat = fs.statSync(full);
            } catch {
                continue;
            }
            if (stat.isFile()) {
                if (stat.mtimeMs > newest) { newest = stat.mtimeMs; }
                continue;
            }
            if (!stat.isDirectory() || depth >= 5) { continue; }
            if (
                entry.name.endsWith('.swiftmodule')
                || entry.name.endsWith('.framework')
                || entry.name === 'Modules'
                || entry.name === 'PackageFrameworks'
            ) {
                walk(full, depth + 1);
            }
        }
    };
    walk(productsDir, 0);
    return newest;
}

export function hasBuiltSwiftModule(productsDir: string, moduleName: string): boolean {
    if (fs.existsSync(path.join(productsDir, `${moduleName}.swiftmodule`))) {
        return true;
    }
    const scanFrameworks = (dir: string): boolean => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return false;
        }
        for (const entry of entries) {
            if (!entry.name.endsWith('.framework')) { continue; }
            const fwPath = path.join(dir, entry.name);
            try {
                if (!fs.statSync(fwPath).isDirectory()) { continue; }
            } catch {
                continue;
            }
            if (fs.existsSync(path.join(fwPath, 'Modules', `${moduleName}.swiftmodule`))) {
                return true;
            }
        }
        return false;
    };
    if (scanFrameworks(productsDir)) {
        return true;
    }
    if (scanFrameworks(path.join(productsDir, 'PackageFrameworks'))) {
        return true;
    }
    return false;
}

/** Translates driver args for `swiftc -frontend -typecheck`, replacing `primaryFile` in place to avoid duplicate-input errors. */
export function buildFrontendTypecheckArgs(compilerArguments: readonly string[], primaryFile: string): string[] {
    const primaryKey = normalizeRealKey(primaryFile);
    const out: string[] = ['-frontend', '-typecheck'];
    let replacedPrimary = false;

    for (let i = 0; i < compilerArguments.length; i += 1) {
        const arg = compilerArguments[i];
        if (arg === '-Xfrontend' && i + 1 < compilerArguments.length) {
            out.push(compilerArguments[i + 1]);
            i += 1;
            continue;
        }
        if (
            !replacedPrimary
            && arg.length > 0
            && !arg.startsWith('-')
            && (canonicalKey(arg) === primaryKey || normalizeRealKey(arg) === primaryKey)
        ) {
            out.push('-primary-file', arg);
            replacedPrimary = true;
            continue;
        }
        out.push(arg);
    }

    if (!replacedPrimary) {
        out.push('-primary-file', primaryFile);
    }
    out.push('-no-color-diagnostics', '-diagnostic-style', 'llvm');
    return out;
}

export function parseSwiftFrontendDiagnostics(
    stderr: string,
    workspaceRoot: string,
    targetFile: string
): { diagnostics: FileDiagnosticEntry[]; globalWarnings: string[] } {
    const realRoot = tryRealPath(workspaceRoot);
    const targetKey = normalizeRealKey(targetFile);
    const diagnostics: FileDiagnosticEntry[] = [];
    const globalWarnings: string[] = [];
    let lastDiag: FileDiagnosticEntry | undefined;

    for (const rawLine of stderr.split(/\r?\n/)) {
        const match = FRONTEND_DIAG_LINE.exec(rawLine);
        if (!match) { continue; }
        const [, rawFile, rawLineNum, rawColNum, rawSeverity, message] = match;
        const lineNum = parseInt(rawLineNum, 10);
        const colNum = rawColNum !== undefined ? parseInt(rawColNum, 10) : 0;
        const severity = rawSeverity as 'error' | 'warning' | 'note';

        if (rawFile === '<unknown>' || lineNum === 0) {
            if (severity === 'error' || severity === 'warning') {
                globalWarnings.push(`${severity}: ${message}`);
            }
            continue;
        }

        const resolvedFile = tryRealPath(path.isAbsolute(rawFile) ? rawFile : path.join(realRoot, rawFile));
        const relFile = isWithinRoot(realRoot, resolvedFile) ? toPosixRel(realRoot, resolvedFile) : rawFile;

        if (severity === 'note') {
            if (lastDiag) {
                lastDiag.notes.push({ file: relFile, line: lineNum, message });
            }
            continue;
        }

        if (normalizeRealKey(resolvedFile) === targetKey) {
            const entry: FileDiagnosticEntry = {
                severity,
                line: lineNum,
                column: colNum,
                message,
                notes: []
            };
            diagnostics.push(entry);
            lastDiag = entry;
        } else {
            lastDiag = undefined;
        }
    }

    return { diagnostics, globalWarnings };
}

export function computeStaleDependents(
    graph: readonly BuildGraphTarget[],
    checkedTargetNames: ReadonlySet<string>
): StaleDependentWarning[] {
    const reverse = new Map<string, Set<string>>();
    for (const target of graph) {
        for (const dep of target.dependencies) {
            let set = reverse.get(dep);
            if (!set) {
                set = new Set<string>();
                reverse.set(dep, set);
            }
            set.add(target.name);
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

interface ResolvedProjectBundle {
    root: string;
    bundlePath: string;
    projectFileRel: string;
    projectName: string;
    definitionPath: string;
    format: 'pbxproj' | 'xcproj';
    contents: string;
}

function resolveProjectForHeadless(
    workspacePath: string,
    projectFileArg?: string
): { ok: true; value: ResolvedProjectBundle } | { ok: false; error: AgentToolErrorResult } {
    const root = resolveRealPath(workspacePath);
    let bundlePath: string;
    if (projectFileArg !== undefined) {
        const candidate = path.isAbsolute(projectFileArg) ? projectFileArg : path.join(root, projectFileArg);
        let real: string;
        try {
            real = resolveRealPath(candidate);
        } catch (error) {
            return { ok: false, error: toolError('WORKSPACE_ESCAPE', (error as Error).message) };
        }
        if (!isWithinRoot(root, real)) {
            return { ok: false, error: toolError('WORKSPACE_ESCAPE', `projectFile "${projectFileArg}" resolves outside workspace`) };
        }
        const baseName = path.basename(real);
        if ((baseName === 'project.pbxproj' || baseName === 'project.xcproj') && path.dirname(real).endsWith('.xcodeproj')) {
            real = path.dirname(real);
        }
        if (!fs.existsSync(real) || !real.endsWith('.xcodeproj')) {
            return { ok: false, error: toolError('PROJECT_NOT_FOUND', `Project bundle not found: ${projectFileArg}`) };
        }
        bundlePath = real;
    } else {
        const bundles = projectBundleNames(root);
        if (bundles.length === 0) {
            return { ok: false, error: toolError('PROJECT_NOT_FOUND', `No .xcodeproj bundle found in ${root}`) };
        }
        if (bundles.length > 1) {
            return {
                ok: false,
                error: toolError('AMBIGUOUS_PROJECT', `Multiple .xcodeproj bundles found (${bundles.join(', ')}); pass projectFile explicitly`, { candidates: bundles })
            };
        }
        bundlePath = path.join(root, bundles[0]);
    }

    const def = resolveProjectFile(bundlePath);
    if ('error' in def) {
        if (def.error === 'both') {
            return { ok: false, error: toolError('AMBIGUOUS_PROJECT', `${path.basename(bundlePath)} holds both project.pbxproj and project.xcproj`) };
        }
        return { ok: false, error: toolError('PROJECT_NOT_FOUND', `${path.basename(bundlePath)} holds neither project.pbxproj nor project.xcproj`) };
    }
    const realDef = resolveRealPath(def.path);
    if (!isWithinRoot(root, realDef)) {
        return { ok: false, error: toolError('WORKSPACE_ESCAPE', `Project definition file resolves outside workspace`) };
    }
    const contents = fs.readFileSync(realDef, 'utf8');
    const parsed = readProject(contents);
    if (typeof parsed === 'string') {
        return { ok: false, error: toolError('PROJECT_UNREADABLE', parsed) };
    }
    return {
        ok: true,
        value: {
            root,
            bundlePath,
            projectFileRel: toPosixRel(root, bundlePath),
            projectName: path.basename(bundlePath, '.xcodeproj'),
            definitionPath: realDef,
            format: def.format,
            contents
        }
    };
}

interface ResolvedBuildContext {
    project: ResolvedProjectBundle;
    config: BuildTaskConfig;
    configuration: string;
    destinationType: DestinationType;
    isTestTarget: boolean;
}

function defaultPlatformsForTarget(
    contents: string,
    targetConfigListId: string,
    configuration: string
): { ios: boolean; mac: boolean } {
    const projectSettings = getProjectBuildSettings(contents, configuration);
    const targetSettings = getBuildSettingsForTarget(contents, targetConfigListId, configuration);
    return platformsSupported(targetSettings, projectSettings);
}

async function resolveDestinationConfig(
    requested: string | undefined,
    supported: { ios: boolean; mac: boolean },
    forDiagnosticsOnly: boolean
): Promise<
    | { ok: true; destinationType: DestinationType; simulatorDevice: string; simulatorUdid: string; isPhysicalDevice?: boolean; deviceIdentifier?: string }
    | { ok: false; error: AgentToolErrorResult }
> {
    if (requested !== undefined) {
        const trimmed = requested.trim();
        const lower = trimmed.toLowerCase();
        if (lower === 'mac' || lower === 'my mac' || lower === 'macos') {
            return { ok: true, destinationType: 'mac', simulatorDevice: 'My Mac', simulatorUdid: '' };
        }
        if (lower === 'simulator') {
            const sims = await listAvailableSimulators();
            const picked = sims.find((s) => s.state === 'Booted')
                ?? sims.find((s) => s.name.includes('iPhone'))
                ?? sims[0];
            if (!picked) {
                if (forDiagnosticsOnly) {
                    return { ok: true, destinationType: 'simulator', simulatorDevice: 'iOS Simulator', simulatorUdid: '' };
                }
                return { ok: false, error: toolError('NO_DESTINATION', 'No available iOS simulator found') };
            }
            return { ok: true, destinationType: 'simulator', simulatorDevice: picked.name, simulatorUdid: picked.udid };
        }
        if (lower === 'device') {
            if (forDiagnosticsOnly) {
                return { ok: true, destinationType: 'device', simulatorDevice: 'Any iOS Device', simulatorUdid: '', isPhysicalDevice: true };
            }
            const devices = await listPhysicalDevices();
            const picked = devices[0];
            if (!picked) {
                return { ok: false, error: toolError('NO_DESTINATION', 'No connected physical iOS device found') };
            }
            return {
                ok: true,
                destinationType: 'device',
                simulatorDevice: picked.name,
                simulatorUdid: picked.udid,
                isPhysicalDevice: true,
                deviceIdentifier: picked.deviceIdentifier
            };
        }
        const sims = await listAvailableSimulators();
        const simMatch = sims.find((s) => s.udid.toLowerCase() === lower || s.name.toLowerCase() === lower);
        if (simMatch) {
            return { ok: true, destinationType: 'simulator', simulatorDevice: simMatch.name, simulatorUdid: simMatch.udid };
        }
        const devices = await listPhysicalDevices();
        const devMatch = devices.find(
            (d) => d.udid.toLowerCase() === lower
                || d.deviceIdentifier.toLowerCase() === lower
                || d.name.toLowerCase() === lower
        );
        if (devMatch) {
            return {
                ok: true,
                destinationType: 'device',
                simulatorDevice: devMatch.name,
                simulatorUdid: devMatch.udid,
                isPhysicalDevice: true,
                deviceIdentifier: devMatch.deviceIdentifier
            };
        }
        return {
            ok: false,
            error: toolError('DESTINATION_NOT_FOUND', `Destination "${requested}" not found among available simulators or devices`)
        };
    }

    if (supported.mac && !supported.ios) {
        return { ok: true, destinationType: 'mac', simulatorDevice: 'My Mac', simulatorUdid: '' };
    }
    if (supported.ios) {
        if (forDiagnosticsOnly) {
            return { ok: true, destinationType: 'simulator', simulatorDevice: 'iOS Simulator', simulatorUdid: '' };
        }
        const sims = await listAvailableSimulators();
        const picked = sims.find((s) => s.state === 'Booted')
            ?? sims.find((s) => s.name.includes('iPhone'))
            ?? sims[0];
        if (picked) {
            return { ok: true, destinationType: 'simulator', simulatorDevice: picked.name, simulatorUdid: picked.udid };
        }
        if (supported.mac) {
            return { ok: true, destinationType: 'mac', simulatorDevice: 'My Mac', simulatorUdid: '' };
        }
        return { ok: false, error: toolError('NO_DESTINATION', 'No available iOS simulator found for this iOS target') };
    }
    return { ok: true, destinationType: 'mac', simulatorDevice: 'My Mac', simulatorUdid: '' };
}

async function resolveBuildContext(
    workspacePath: string,
    args: {
        projectFile?: string;
        scheme?: string;
        target?: string;
        configuration?: string;
        destination?: string;
    },
    forDiagnosticsOnly: boolean
): Promise<{ ok: true; value: ResolvedBuildContext } | { ok: false; error: AgentToolErrorResult }> {
    const proj = resolveProjectForHeadless(workspacePath, args.projectFile);
    if (!proj.ok) {
        return proj;
    }
    const { bundlePath, projectFileRel, contents } = proj.value;
    const nativeTargets = parseNativeTargets(contents);
    if (nativeTargets.length === 0) {
        return { ok: false, error: toolError('TARGET_NOT_FOUND', `No native targets found in ${projectFileRel}`) };
    }

    let username = '';
    try { username = os.userInfo().username; } catch { /* ignore */ }
    const schemeFiles = readSchemeFiles(bundlePath, username);
    const schemeNames = [...schemeFiles.keys()].sort();
    const targetByName = new Map(nativeTargets.map((t) => [t.name, t]));

    let schemeName = args.scheme;
    if (schemeName !== undefined) {
        if (!schemeFiles.has(schemeName) && !targetByName.has(schemeName)) {
            return {
                ok: false,
                error: toolError('SCHEME_NOT_FOUND', `Scheme "${schemeName}" not found in ${projectFileRel}`)
            };
        }
    } else if (args.target !== undefined && targetByName.has(args.target)) {
        const matchingScheme = schemeNames.find((s) => schemeFiles.get(s)?.has(args.target!));
        schemeName = matchingScheme ?? args.target;
    } else if (schemeNames.length > 0) {
        const appScheme = schemeNames.find((s) => {
            const members = schemeFiles.get(s);
            if (!members) { return false; }
            for (const name of members) {
                const t = targetByName.get(name);
                if (t && !isTestTarget(t.productType)) { return true; }
            }
            return false;
        });
        schemeName = appScheme ?? schemeNames[0];
    } else {
        const primary = nativeTargets.find((t) => !isTestTarget(t.productType)) ?? nativeTargets[0];
        schemeName = primary.name;
    }

    let target = args.target !== undefined ? targetByName.get(args.target) : undefined;
    if (args.target !== undefined && !target) {
        return { ok: false, error: toolError('TARGET_NOT_FOUND', `Target "${args.target}" not found in ${projectFileRel}`) };
    }
    if (!target) {
        const schemeMembers = schemeFiles.get(schemeName);
        if (schemeMembers) {
            const memberTargets = [...schemeMembers]
                .map((n) => targetByName.get(n))
                .filter((t): t is NonNullable<typeof t> => t !== undefined);
            target = memberTargets.find((t) => !isTestTarget(t.productType)) ?? memberTargets[0];
        }
        target ??= targetByName.get(schemeName)
            ?? nativeTargets.find((t) => !isTestTarget(t.productType))
            ?? nativeTargets[0];
    }

    const parsedConfigs = projectConfigurationNames(contents);
    const configNames = parsedConfigs.length > 0 ? parsedConfigs : [DEFAULT_BUILD_CONFIGURATION];
    if (args.configuration !== undefined && !configNames.includes(args.configuration)) {
        return {
            ok: false,
            error: toolError('CONFIGURATION_NOT_FOUND', `Configuration "${args.configuration}" not found in ${projectFileRel}`)
        };
    }
    const configuration = configurationForProject(args.configuration, configNames) ?? DEFAULT_BUILD_CONFIGURATION;
    const supported = defaultPlatformsForTarget(contents, target.buildConfigurationListId, configuration);
    const dest = await resolveDestinationConfig(args.destination, supported, forDiagnosticsOnly);
    if (!dest.ok) {
        return dest;
    }

    const config: BuildTaskConfig = {
        projectFile: projectFileRel,
        schemeName,
        targetName: target.name,
        productName: resolveProductName(contents, target, projectFileRel, configuration),
        simulatorDevice: dest.simulatorDevice,
        simulatorUdid: dest.simulatorUdid,
        destinationType: dest.destinationType,
        ...(dest.isPhysicalDevice ? { isPhysicalDevice: true } : {}),
        ...(dest.deviceIdentifier ? { deviceIdentifier: dest.deviceIdentifier } : {}),
        buildConfiguration: configuration
    };

    return {
        ok: true,
        value: {
            project: proj.value,
            config,
            configuration,
            destinationType: dest.destinationType,
            isTestTarget: isTestTarget(target.productType)
        }
    };
}

async function detectSwiftVersion(): Promise<string> {
    try {
        const { stdout } = await execFile('xcrun', ['swift', '--version'], { encoding: 'utf8' });
        const match = /Swift version (\d+\.\d+(?:\.\d+)?)/.exec(stdout);
        return match ? match[1] : '6.0';
    } catch {
        return '6.0';
    }
}

const SWIFTC_KILL_AFTER_MS = 500;

function runSwiftcFrontend(
    args: readonly string[],
    cwd: string,
    signal?: AbortSignal
): Promise<{ exitCode: number | null; stderr: string; cancelled: boolean }> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve({ exitCode: null, stderr: '', cancelled: true });
            return;
        }
        const child = spawn('xcrun', ['swiftc', ...args], {
            cwd,
            env: process.env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stderr = '';
        let cancelled = false;
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const decoder = new StringDecoder('utf8');

        const signalGroup = (sig: NodeJS.Signals): void => {
            if (child.pid) {
                try {
                    process.kill(-child.pid, sig);
                    return;
                } catch { /* fall through */ }
            }
            try { child.kill(sig); } catch { /* already gone */ }
        };

        const onAbort = (): void => {
            cancelled = true;
            signalGroup('SIGTERM');
            if (!killTimer) {
                killTimer = setTimeout(() => signalGroup('SIGKILL'), SWIFTC_KILL_AFTER_MS);
                killTimer.unref();
            }
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        child.stderr?.on('data', (chunk: Buffer) => { stderr += decoder.write(chunk); });
        child.stdout?.on('data', () => { /* drain stdout */ });

        const done = (code: number | null): void => {
            if (settled) { return; }
            settled = true;
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = undefined;
            }
            signal?.removeEventListener('abort', onAbort);
            stderr += decoder.end();
            resolve({ exitCode: code, stderr, cancelled });
        };
        child.on('close', (code) => done(code));
        child.on('error', (err) => {
            stderr += err.message;
            done(null);
        });
    });
}

type ArgCheck<T> = { ok: true; value: T } | { ok: false; error: AgentToolErrorResult };

function optionalStringArg(args: Record<string, unknown>, key: string): ArgCheck<string | undefined> {
    const val = args[key];
    if (val === undefined) { return { ok: true, value: undefined }; }
    if (typeof val !== 'string' || val.length === 0) {
        return { ok: false, error: toolError('INVALID_ARGUMENTS', `Argument "${key}" must be a non-empty string`) };
    }
    return { ok: true, value: val };
}

function optionalStringArrayArg(args: Record<string, unknown>, key: string): ArgCheck<string[] | undefined> {
    const val = args[key];
    if (val === undefined) { return { ok: true, value: undefined }; }
    if (!Array.isArray(val) || !val.every((item) => typeof item === 'string')) {
        return { ok: false, error: toolError('INVALID_ARGUMENTS', `Argument "${key}" must be an array of strings`) };
    }
    return { ok: true, value: val as string[] };
}

function optionalBoolArg(args: Record<string, unknown>, key: string): ArgCheck<boolean | undefined> {
    const val = args[key];
    if (val === undefined) { return { ok: true, value: undefined }; }
    if (typeof val !== 'boolean') {
        return { ok: false, error: toolError('INVALID_ARGUMENTS', `Argument "${key}" must be a boolean`) };
    }
    return { ok: true, value: val };
}

export function createHeadlessBackend(
    workspacePath: string,
    options: HeadlessCoreOptions = {}
): AgentToolBackend {
    const root = resolveRealPath(workspacePath);
    const storageRoot = options.storageWorkspacePath ? path.resolve(options.storageWorkspacePath) : root;
    const log = options.logger ?? (() => undefined);
    let toolchainPromise: Promise<XcodeToolchain> | undefined;
    let swiftVersionPromise: Promise<string> | undefined;

    const getToolchain = (): Promise<XcodeToolchain> => {
        if (options.toolchain) {
            return Promise.resolve(options.toolchain);
        }
        toolchainPromise ??= detectXcodeToolchain();
        return toolchainPromise;
    };

    const getSwiftVersion = (): Promise<string> => {
        swiftVersionPromise ??= detectSwiftVersion();
        return swiftVersionPromise;
    };

    const handleStatus = async (args: Record<string, unknown>): Promise<StatusResult | AgentToolErrorResult> => {
        const projectFileArg = optionalStringArg(args, 'projectFile');
        if (!projectFileArg.ok) { return projectFileArg.error; }
        const indexPath = indexPathForWorkspace(storageRoot, options.indexBaseDir);
        const moduleCachePath = path.join(indexPath, 'ModuleCache');
        const moduleCacheWarm = isImplicitModuleCacheWarm(moduleCachePath);
        const swiftFormatConfigPath = resolveSwiftFormatConfigPath(root, options.formatBaseDir);
        const [toolchain, swiftVersion, latestRuns] = await Promise.all([
            getToolchain(),
            getSwiftVersion(),
            readLatestRunsIndex(storageRoot, options.runsBaseDir)
        ]);

        const ctx = await resolveBuildContext(root, { projectFile: projectFileArg.value }, true);
        if (!ctx.ok) {
            if (ctx.error.code === 'WORKSPACE_ESCAPE') {
                return ctx.error;
            }
            return {
                ok: true,
                mode: 'headless',
                workspacePath: root,
                indexPath,
                moduleCacheWarm,
                xcodeVersion: formatXcodeVersion(toolchain),
                swiftVersion,
                swiftFormatConfigPath,
                ...(latestRuns ? { latestRuns } : {}),
                projectError: ctx.error.error,
                code: ctx.error.code
            };
        }

        const { project, config, configuration } = ctx.value;
        return {
            ok: true,
            mode: 'headless',
            workspacePath: root,
            projectFile: project.projectFileRel,
            format: project.format,
            scheme: config.schemeName,
            target: config.targetName,
            configuration,
            destination: runDestinationFromConfig(config),
            derivedDataPath: derivedDataPathForScheme(storageRoot, config.schemeName, options.derivedDataBaseDir),
            indexPath,
            moduleCacheWarm,
            xcodeVersion: formatXcodeVersion(toolchain),
            swiftVersion,
            swiftFormatConfigPath,
            ...(latestRuns ? { latestRuns } : {})
        };
    };

    const handleDiagnostics = async (
        args: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<DiagnosticsResult> => {
        const filesArg = optionalStringArrayArg(args, 'files');
        if (!filesArg.ok || !filesArg.value || filesArg.value.length === 0) {
            return toolError('INVALID_ARGUMENTS', 'diagnostics requires a non-empty "files" string array');
        }
        const projectFileArg = optionalStringArg(args, 'projectFile');
        if (!projectFileArg.ok) { return projectFileArg.error; }
        const schemeArg = optionalStringArg(args, 'scheme');
        if (!schemeArg.ok) { return schemeArg.error; }
        const configArg = optionalStringArg(args, 'configuration');
        if (!configArg.ok) { return configArg.error; }
        const destArg = optionalStringArg(args, 'destination');
        if (!destArg.ok) { return destArg.error; }
        const allowColdArg = optionalBoolArg(args, 'allowColdCache');
        if (!allowColdArg.ok) { return allowColdArg.error; }
        const rawFiles = filesArg.value;

        const resolvedFiles: Array<{ canonical: string; key: string; relPath: string }> = [];
        for (const raw of rawFiles) {
            const abs = path.isAbsolute(raw) ? raw : path.join(root, raw);
            let real: string;
            try {
                real = resolveRealPath(abs);
            } catch (error) {
                return toolError('WORKSPACE_ESCAPE', (error as Error).message);
            }
            if (!isWithinRoot(root, real)) {
                return toolError('WORKSPACE_ESCAPE', `File "${raw}" resolves outside workspace (${root})`);
            }
            let stat: fs.Stats;
            try {
                stat = await fsp.stat(real);
            } catch {
                return toolError('FILE_NOT_FOUND', `File not found on disk: ${raw}`);
            }
            if (!stat.isFile()) {
                return toolError('FILE_NOT_FOUND', `Path is not a file: ${raw}`);
            }
            const canonical = canonicalPath(real);
            resolvedFiles.push({ canonical, key: normalizeRealKey(real), relPath: toPosixRel(root, real) });
        }

        const ctx = await resolveBuildContext(
            root,
            {
                projectFile: projectFileArg.value,
                scheme: schemeArg.value,
                configuration: configArg.value,
                destination: destArg.value
            },
            true
        );
        if (!ctx.ok) {
            return ctx.error;
        }

        const { project, config, configuration, destinationType } = ctx.value;
        const projectDir = path.dirname(project.bundlePath);
        const indexPath = indexPathForWorkspace(storageRoot, options.indexBaseDir);
        const moduleCachePath = path.join(indexPath, 'ModuleCache');
        const wasWarm = isImplicitModuleCacheWarm(moduleCachePath);
        const allowColdCache = allowColdArg.value === true;

        if (!wasWarm && !allowColdCache) {
            return {
                ok: true,
                engine: 'swiftc-frontend',
                cacheState: 'cold',
                files: [],
                staleDependents: [],
                warnings: [
                    `No warm Swift module cache found at ${moduleCachePath}. Open this workspace in VS Code for live SourceKit-LSP diagnostics, or call diagnostics with allowColdCache: true once (~10-25s) to warm the headless cache for ~40-120ms checks.`
                ]
            };
        }

        // Choose productsRoot independently of moduleCachePath by newest nested .swiftmodule mtime.
        const productSubdir = productDirForDestination(destinationType, configuration);
        const editorProducts = editorProductsRoot(storageRoot, options.indexBaseDir);
        const schemeProducts = path.join(
            derivedDataPathForScheme(storageRoot, config.schemeName, options.derivedDataBaseDir),
            'Build',
            'Products'
        );
        const editorMtime = newestProductMtimeMs(path.join(editorProducts, productSubdir));
        const schemeMtime = newestProductMtimeMs(path.join(schemeProducts, productSubdir));
        const chosenProductsRoot = schemeMtime >= editorMtime && schemeMtime >= 0
            ? schemeProducts
            : (editorMtime >= 0 ? editorProducts : schemeProducts);
        const chosenProductsDir = path.join(chosenProductsRoot, productSubdir);

        const [toolchain, swiftVersion] = await Promise.all([getToolchain(), getSwiftVersion()]);
        const graph = buildGraph({
            contents: project.contents,
            projectDir,
            projectName: project.projectName,
            configurationName: configuration,
            destination: destinationType,
            developerDir: toolchain.developerDir,
            productsRoot: chosenProductsRoot,
            moduleCachePath,
            toolchainSwiftVersion: swiftVersion,
            hostArchitecture: hostArchitecture(),
            logger: log
        });
        if (typeof graph === 'string') {
            return toolError('PROJECT_UNREADABLE', graph);
        }

        const targetByName = new Map(graph.map((t) => [t.name, t]));
        const targetsForFile = new Map<string, BuildGraphTarget[]>();
        const addTargetForKey = (key: string, target: BuildGraphTarget): void => {
            let list = targetsForFile.get(key);
            if (!list) {
                list = [];
                targetsForFile.set(key, list);
            }
            if (!list.includes(target)) {
                list.push(target);
            }
        };
        for (const target of graph) {
            for (const source of target.sources) {
                const rawKey = canonicalKey(source);
                const realKey = normalizeRealKey(source);
                addTargetForKey(rawKey, target);
                if (realKey !== rawKey) {
                    addTargetForKey(realKey, target);
                }
            }
        }

        // Ensure Index/<key>/workspace.json exists so 30-day unused-tree cleanup tracks headless caches.
        await writeWorkspaceMarker(indexPath, storageRoot).catch(() => undefined);
        fs.mkdirSync(moduleCachePath, { recursive: true });

        const reports: FileDiagnosticsReport[] = [];
        const checkedTargetNames = new Set<string>();
        const warningsSet = new Set<string>();

        // Run files sequentially so cold-cache warming never races on identical Clang SDK .pcm writes.
        for (const file of resolvedFiles) {
            if (signal?.aborted) {
                return toolError('CANCELLED', 'Diagnostics request was cancelled');
            }
            const owners = targetsForFile.get(file.key) ?? [];
            if (owners.length === 0) {
                reports.push({
                    path: file.relPath,
                    target: null,
                    unsavedBuffer: false,
                    diagnostics: [],
                    warning: 'File does not belong to any build target'
                });
                continue;
            }
            const chosenTarget = owners.find((t) => t.name === config.targetName) ?? owners[0];
            checkedTargetNames.add(chosenTarget.name);

            const includeIdx = chosenTarget.compilerArguments.indexOf('-I');
            const targetProductsDir = includeIdx >= 0 && includeIdx + 1 < chosenTarget.compilerArguments.length
                ? chosenTarget.compilerArguments[includeIdx + 1]
                : chosenProductsDir;

            for (const depName of chosenTarget.dependencies) {
                const depTarget = targetByName.get(depName);
                const depModule = depTarget?.moduleName ?? depName;
                if (!hasBuiltSwiftModule(targetProductsDir, depModule)) {
                    warningsSet.add(
                        `Upstream module "${depModule}" (target "${depName}") was not found under ${targetProductsDir}; run build if imports fail.`
                    );
                }
            }
            for (const pkgProduct of chosenTarget.packageProducts) {
                if (!hasBuiltSwiftModule(targetProductsDir, pkgProduct)) {
                    warningsSet.add(
                        `Package product "${pkgProduct}" was not found under ${targetProductsDir}; run build if package imports fail.`
                    );
                }
            }

            const frontendArgs = buildFrontendTypecheckArgs(chosenTarget.compilerArguments, file.canonical);
            const run = await runSwiftcFrontend(frontendArgs, projectDir, signal);
            if (run.cancelled) {
                return toolError('CANCELLED', 'Diagnostics request was cancelled');
            }
            const { diagnostics, globalWarnings } = parseSwiftFrontendDiagnostics(run.stderr, root, file.canonical);
            for (const w of globalWarnings) { warningsSet.add(w); }
            // Never return a silent false-green when swiftc -frontend exits non-zero without a parsed error.
            const hasReportedError = diagnostics.some((d) => d.severity === 'error')
                || globalWarnings.some((w) => w.startsWith('error:'));
            if (run.exitCode !== 0 && !hasReportedError) {
                const firstLine = run.stderr
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .find((line) => line.length > 0);
                warningsSet.add(
                    firstLine
                        ? `error: swiftc -frontend failed for ${file.relPath}: ${firstLine}`
                        : `error: swiftc -frontend exited with code ${run.exitCode ?? 'unknown'} for ${file.relPath}`
                );
            }
            reports.push({
                path: file.relPath,
                target: chosenTarget.name,
                unsavedBuffer: false,
                diagnostics
            });
        }

        const staleDependents = computeStaleDependents(graph, checkedTargetNames);
        const cacheState = wasWarm
            ? 'warm'
            : (isImplicitModuleCacheWarm(moduleCachePath) ? 'warmed' : 'cold');
        return {
            ok: true,
            engine: 'swiftc-frontend',
            cacheState,
            files: reports,
            staleDependents,
            warnings: [...warningsSet]
        };
    };

    const handleBuild = async (
        args: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<BuildToolResult> => {
        const forTestingArg = optionalBoolArg(args, 'forTesting');
        if (!forTestingArg.ok) { return forTestingArg.error; }
        const waitIfBusyArg = optionalBoolArg(args, 'waitIfBusy');
        if (!waitIfBusyArg.ok) { return waitIfBusyArg.error; }
        const projectFileArg = optionalStringArg(args, 'projectFile');
        if (!projectFileArg.ok) { return projectFileArg.error; }
        const schemeArg = optionalStringArg(args, 'scheme');
        if (!schemeArg.ok) { return schemeArg.error; }
        const targetArg = optionalStringArg(args, 'target');
        if (!targetArg.ok) { return targetArg.error; }
        const configArg = optionalStringArg(args, 'configuration');
        if (!configArg.ok) { return configArg.error; }
        const destArg = optionalStringArg(args, 'destination');
        if (!destArg.ok) { return destArg.error; }

        if (signal?.aborted) {
            return toolError('CANCELLED', 'Build request was cancelled before starting');
        }
        const forTesting = forTestingArg.value === true;
        const ctx = await resolveBuildContext(
            root,
            {
                projectFile: projectFileArg.value,
                scheme: schemeArg.value,
                target: targetArg.value,
                configuration: configArg.value,
                destination: destArg.value
            },
            false
        );
        if (!ctx.ok) {
            return ctx.error;
        }
        if (signal?.aborted) {
            return toolError('CANCELLED', 'Build request was cancelled before starting');
        }

        const { config, configuration, isTestTarget } = ctx.value;
        const effectiveConfig = forTesting ? DEFAULT_BUILD_CONFIGURATION : configuration;
        const toolchain = await getToolchain();
        if (signal?.aborted) {
            return toolError('CANCELLED', 'Build request was cancelled before starting');
        }
        const headlessToolchain: XcodeToolchain = { ...toolchain, simulatorUI: null };
        const derivedDataWorkspace = derivedDataWorkspacePath(storageRoot, options.derivedDataBaseDir);
        const derivedDataPath = derivedDataPathForScheme(storageRoot, config.schemeName, options.derivedDataBaseDir);
        await writeWorkspaceMarker(derivedDataWorkspace, storageRoot).catch((error) => {
            log(`[derived-data] could not write workspace marker: ${(error as Error).message}`);
        });

        let resultBundlePath = tryCreateTransientResultBundlePath(log);
        const commandLine = forTesting
            ? testingViewCommandLine(
                config,
                root,
                {
                    action: 'build-for-testing',
                    include: isTestTarget ? [config.targetName] : [],
                    exclude: [],
                    resultBundlePath,
                    derivedDataPath
                },
                headlessToolchain
            )
            : buildCommandLine(config, root, { resultBundlePath, derivedDataPath });

        const session = startRun({
            kind: 'build',
            buildAction: forTesting ? 'build-for-testing' : 'build',
            workspacePath: storageRoot,
            projectFile: config.projectFile,
            schemeName: config.schemeName,
            targetName: config.targetName,
            configuration: effectiveConfig,
            destination: runDestinationFromConfig(config),
            devBundleId: false,
            xcodeVersion: formatXcodeVersion(toolchain),
            runsBase: options.runsBaseDir,
            log
        });

        const controller = new AbortController();
        const onOuterAbort = (): void => controller.abort();
        if (signal?.aborted) {
            controller.abort();
        } else {
            signal?.addEventListener('abort', onOuterAbort, { once: true });
        }

        const decoder = new StringDecoder('utf8');
        try {
            const bg = await runBackgroundBuild(
                commandLine,
                root,
                controller.signal,
                (bytes) => { session.appendLog(decoder.write(bytes)); }
            );
            const trailing = decoder.end();
            if (trailing.length > 0) { session.appendLog(trailing); }

            const cancelled = bg.stopped || controller.signal.aborted;
            const exitCode = bg.exitCode ?? (cancelled ? 130 : 1);
            const status = cancelled ? 'cancelled' : (exitCode === 0 ? 'passed' : 'failed');
            const record = (await session.finish({
                status,
                exitCode,
                resultBundlePath
            })) as BuildRunRecord;
            resultBundlePath = undefined;

            return {
                ok: true,
                status,
                action: forTesting ? 'build-for-testing' : 'build',
                scheme: config.schemeName,
                target: config.targetName,
                configuration: effectiveConfig,
                destination: record.destination,
                durationMs: record.durationMs ?? 0,
                exitCode,
                errorCount: record.build.errorCount,
                warningCount: record.build.warningCount,
                errors: record.build.errors,
                warnings: record.build.warnings,
                recordPath: record.recordPath,
                logPath: record.logPath
            };
        } finally {
            signal?.removeEventListener('abort', onOuterAbort);
            if (resultBundlePath) {
                await removeTransientResultBundle(resultBundlePath, log).catch(() => undefined);
            }
        }
    };

    const handleTest = async (
        args: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<TestListResult | TestRunToolResult> => {
        const actionArg = optionalStringArg(args, 'action');
        if (!actionArg.ok) { return actionArg.error; }
        const action = actionArg.value ?? 'run';
        if (action !== 'run' && action !== 'list') {
            return toolError('INVALID_ARGUMENTS', `test "action" must be "run" or "list", got "${action}"`);
        }
        const projectFileArg = optionalStringArg(args, 'projectFile');
        if (!projectFileArg.ok) { return projectFileArg.error; }
        const schemeArg = optionalStringArg(args, 'scheme');
        if (!schemeArg.ok) { return schemeArg.error; }
        const destArg = optionalStringArg(args, 'destination');
        if (!destArg.ok) { return destArg.error; }
        const targetsArg = optionalStringArrayArg(args, 'targets');
        if (!targetsArg.ok) { return targetsArg.error; }
        const testsArg = optionalStringArrayArg(args, 'tests');
        if (!testsArg.ok) { return testsArg.error; }
        const excludeArg = optionalStringArrayArg(args, 'exclude');
        if (!excludeArg.ok) { return excludeArg.error; }

        const ctx = await resolveBuildContext(
            root,
            {
                projectFile: projectFileArg.value,
                scheme: schemeArg.value,
                destination: destArg.value
            },
            action === 'list'
        );
        if (!ctx.ok) {
            return ctx.error;
        }
        const { project, config, destinationType } = ctx.value;
        const projectDir = path.dirname(project.bundlePath);
        const [toolchain, swiftVersion] = await Promise.all([
            getToolchain(),
            getSwiftVersion()
        ]);
        const indexPath = indexPathForWorkspace(storageRoot, options.indexBaseDir);
        const derivedDataPath = derivedDataPathForScheme(storageRoot, config.schemeName, options.derivedDataBaseDir);

        const graph = buildGraph({
            contents: project.contents,
            projectDir,
            projectName: project.projectName,
            configurationName: DEFAULT_BUILD_CONFIGURATION,
            destination: destinationType,
            developerDir: toolchain.developerDir,
            productsRoot: path.join(derivedDataPath, 'Build', 'Products'),
            moduleCachePath: path.join(indexPath, 'ModuleCache'),
            toolchainSwiftVersion: swiftVersion,
            hostArchitecture: hostArchitecture(),
            logger: log
        });
        if (typeof graph === 'string') {
            return toolError('PROJECT_UNREADABLE', graph);
        }

        const testTargets = graph.filter((t) => t.isTest);
        const needsFolderFallback = testTargets.some((t) => t.sources.length === 0);
        const inspected = needsFolderFallback
            ? await inspectProject(root, { projectFile: project.projectFileRel })
            : undefined;
        const targetFolderByName = new Map(
            (inspected?.ok ? inspected.targets : [])
                .filter((t) => t.folder !== undefined)
                .map((t) => [t.name, path.join(root, t.folder!)])
        );

        const scannedNodes: TestNode[] = testTargets.map((target) => {
            if (target.sources.length > 0) {
                return scanTestSources(target.name, target.sources);
            }
            const folder = targetFolderByName.get(target.name);
            return folder ? scanTestFiles(target.name, folder) : { id: target.name, label: target.name, kind: 'target', children: [] };
        });

        if (action === 'list') {
            const warnings = [
                'Headless test discovery scans XCTestCase declarations only; Swift Testing (@Test/@Suite) and custom XCTestCase subclasses require an open VS Code window with SourceKit-LSP.'
            ];
            return {
                ok: true,
                source: 'scan',
                targets: scannedNodes,
                counts: countTree(scannedNodes),
                warnings
            };
        }

        if (testTargets.length === 0) {
            return toolError('NO_TEST_TARGETS', `No test targets found in ${project.projectFileRel}`);
        }

        const targetsFilter = targetsArg.value ?? [];
        const testsFilter = testsArg.value ?? [];
        const excludeFilter = excludeArg.value ?? [];

        const testTargetNameSet = new Set(testTargets.map((t) => t.name));
        for (const requestedTarget of targetsFilter) {
            if (!testTargetNameSet.has(requestedTarget)) {
                return toolError(
                    'TARGET_NOT_FOUND',
                    `Test target "${requestedTarget}" not found (available: ${[...testTargetNameSet].join(', ')})`
                );
            }
        }

        if (signal?.aborted) {
            return toolError('CANCELLED', 'Test request was cancelled before starting');
        }
        const include = [...new Set([...targetsFilter, ...testsFilter])];
        const exclude = [...new Set(excludeFilter)];

        const derivedDataWorkspace = derivedDataWorkspacePath(storageRoot, options.derivedDataBaseDir);
        await writeWorkspaceMarker(derivedDataWorkspace, storageRoot).catch((error) => {
            log(`[derived-data] could not write workspace marker: ${(error as Error).message}`);
        });

        const scannedIds = new Set<string>();
        const walkIds = (node: TestNode): void => {
            scannedIds.add(node.id);
            for (const child of node.children) { walkIds(child); }
        };
        for (const node of scannedNodes) { walkIds(node); }

        const targetsByModule = new Map<string, string[]>();
        for (const t of testTargets) {
            const list = targetsByModule.get(t.moduleName) ?? [];
            list.push(t.name);
            targetsByModule.set(t.moduleName, list);
        }
        const allTestTargetNames = testTargets.map((t) => t.name);
        const resolveConsoleId = (qualifiedClass: string, method: string): string | undefined => {
            const exact = consoleTestId(
                qualifiedClass,
                method,
                (mod) => targetsByModule.get(mod) ?? [mod],
                allTestTargetNames,
                (id) => scannedIds.has(id)
            );
            if (exact) { return exact; }
            // Fallback for inherited/extension XCTestCase methods not captured by static scan
            const parts = qualifiedClass.split('.');
            const className = parts[parts.length - 1];
            const candidates = parts.length > 1
                ? (targetsByModule.get(parts[0]) ?? [parts[0]])
                : allTestTargetNames;
            const chosen = [...candidates].sort()[0];
            return chosen ? `${chosen}/${className}/${method}` : undefined;
        };

        const headlessToolchain: XcodeToolchain = { ...toolchain, simulatorUI: null };
        const useResultStream = resultStreamMeasured(headlessToolchain) && destinationType !== 'device';
        let streamDir: string | undefined;
        let streamFile: string | undefined;
        let resultBundlePath = tryCreateTransientResultBundlePath(log);

        if (useResultStream && resultBundlePath) {
            try {
                streamDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsxcode-agent-test-stream-'));
                streamFile = path.join(streamDir, 'results.stream');
                fs.writeFileSync(streamFile, '');
            } catch {
                streamDir = undefined;
                streamFile = undefined;
            }
        }

        const commandLine = testingViewCommandLine(
            config,
            root,
            {
                action: 'test',
                include,
                exclude,
                ...(streamFile && resultBundlePath
                    ? { resultStream: { file: streamFile, bundle: resultBundlePath } }
                    : { resultBundlePath }),
                derivedDataPath
            },
            headlessToolchain
        );

        const session = startRun({
            kind: 'test',
            workspacePath: storageRoot,
            projectFile: config.projectFile,
            schemeName: config.schemeName,
            targetName: targetsFilter.length === 1 ? targetsFilter[0] : config.targetName,
            configuration: DEFAULT_BUILD_CONFIGURATION,
            destination: runDestinationFromConfig(config),
            devBundleId: false,
            xcodeVersion: formatXcodeVersion(toolchain),
            runsBase: options.runsBaseDir,
            log
        });

        const defaultTarget = targetsFilter.length === 1
            ? targetsFilter[0]
            : (testTargets.length === 1 ? testTargets[0].name : undefined);
        const results = new RunResults(scannedIds, defaultTarget ? { defaultTarget } : undefined);
        const streamReader = new ResultStreamReader();
        let streamOffset = 0;

        const drainStream = (): void => {
            if (!streamFile) { return; }
            let fd: number | undefined;
            try {
                fd = fs.openSync(streamFile, 'r');
                const buf = Buffer.alloc(64 * 1024);
                for (;;) {
                    const bytesRead = fs.readSync(fd, buf, 0, buf.length, streamOffset);
                    if (bytesRead <= 0) { break; }
                    streamOffset += bytesRead;
                    for (const event of streamReader.push(buf.subarray(0, bytesRead))) {
                        results.stream(event);
                    }
                }
            } catch {
                // Stream not written yet or already gone.
            } finally {
                if (fd !== undefined) { fs.closeSync(fd); }
            }
        };

        const pollTimer = streamFile ? setInterval(drainStream, STREAM_POLL_MS) : undefined;
        pollTimer?.unref();

        const controller = new AbortController();
        const onOuterAbort = (): void => controller.abort();
        if (signal?.aborted) {
            controller.abort();
        } else {
            signal?.addEventListener('abort', onOuterAbort, { once: true });
        }

        const outDecoder = new StringDecoder('utf8');
        let lineBuf = '';
        const processConsoleLine = (line: string): void => {
            results.console(line, resolveConsoleId);
        };

        try {
            const bg = await runBackgroundBuild(
                commandLine,
                root,
                controller.signal,
                (bytes) => {
                    const text = outDecoder.write(bytes);
                    session.appendLog(text);
                    lineBuf += text;
                    let nl = lineBuf.indexOf('\n');
                    while (nl !== -1) {
                        processConsoleLine(lineBuf.slice(0, nl).replace(/\r$/, ''));
                        lineBuf = lineBuf.slice(nl + 1);
                        nl = lineBuf.indexOf('\n');
                    }
                }
            );
            const trailing = outDecoder.end();
            if (trailing.length > 0) {
                session.appendLog(trailing);
                lineBuf += trailing;
            }
            if (lineBuf.length > 0) {
                processConsoleLine(lineBuf.replace(/\r$/, ''));
            }
            if (pollTimer) { clearInterval(pollTimer); }
            drainStream();

            const cancelled = bg.stopped || controller.signal.aborted;
            const exitCode = bg.exitCode ?? (cancelled ? 130 : 1);
            // Settle crashed/timed-out tests, skipped parameterized tests, and repeating test plans before summarizing.
            results.end([], cancelled);
            const summary = results.summary();
            const includeBuildDiagnostics = !cancelled && exitCode !== 0 && summary.failed === 0;
            const status = cancelled ? 'cancelled' : (exitCode === 0 && summary.failed === 0 ? 'passed' : 'failed');

            const record = (await session.finish({
                status,
                exitCode,
                ...summary,
                includeBuildDiagnostics,
                resultBundlePath,
                keepResultBundle: false
            })) as TestRunRecord;
            resultBundlePath = undefined;

            return {
                ok: true,
                status,
                passed: record.test.passed,
                failed: record.test.failed,
                skipped: record.test.skipped,
                failures: record.test.failures,
                tests: record.test.tests,
                ...(record.test.buildErrors ? { buildErrors: record.test.buildErrors } : {}),
                ...(record.test.buildWarnings ? { buildWarnings: record.test.buildWarnings } : {}),
                durationMs: record.durationMs ?? 0,
                exitCode,
                recordPath: record.recordPath,
                logPath: record.logPath
            };
        } finally {
            if (pollTimer) { clearInterval(pollTimer); }
            signal?.removeEventListener('abort', onOuterAbort);
            if (streamDir) {
                try { fs.rmSync(streamDir, { recursive: true, force: true }); } catch { /* ignore */ }
            }
            if (resultBundlePath) {
                await removeTransientResultBundle(resultBundlePath, log).catch(() => undefined);
            }
        }
    };

    return {
        async callTool(name: AgentToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<AgentToolResult> {
            switch (name) {
                case 'status':
                    return handleStatus(args);
                case 'project': {
                    const projectFile = optionalStringArg(args, 'projectFile');
                    if (!projectFile.ok) { return projectFile.error; }
                    const target = optionalStringArg(args, 'target');
                    if (!target.ok) { return target.error; }
                    const configuration = optionalStringArg(args, 'configuration');
                    if (!configuration.ok) { return configuration.error; }
                    const settingKeys = optionalStringArrayArg(args, 'settingKeys');
                    if (!settingKeys.ok) { return settingKeys.error; }
                    return inspectProject(root, {
                        projectFile: projectFile.value,
                        target: target.value,
                        configuration: configuration.value,
                        settingKeys: settingKeys.value
                    });
                }
                case 'diagnostics':
                    return handleDiagnostics(args, signal);
                case 'build':
                    return handleBuild(args, signal);
                case 'test':
                    return handleTest(args, signal);
                case 'select':
                    return toolError(
                        'HEADLESS_UNSUPPORTED',
                        'Persistent selection requires an open VS Code window. Pass scheme, configuration, or destination directly to build, test, or diagnostics in headless mode.',
                        { mode: 'headless' }
                    );
                case 'which_targets': {
                    const paths = optionalStringArrayArg(args, 'paths');
                    if (!paths.ok || !paths.value || paths.value.length === 0) {
                        return toolError('INVALID_ARGUMENTS', 'which_targets requires a non-empty "paths" string array');
                    }
                    const projectFile = optionalStringArg(args, 'projectFile');
                    if (!projectFile.ok) { return projectFile.error; }
                    return whichTargets(root, paths.value, { projectFile: projectFile.value });
                }
                case 'add_files': {
                    const paths = optionalStringArrayArg(args, 'paths');
                    if (!paths.ok || !paths.value || paths.value.length === 0) {
                        return toolError('INVALID_ARGUMENTS', 'add_files requires a non-empty "paths" string array');
                    }
                    const projectFile = optionalStringArg(args, 'projectFile');
                    if (!projectFile.ok) { return projectFile.error; }
                    const target = optionalStringArg(args, 'target');
                    if (!target.ok) { return target.error; }
                    return addProjectFiles(root, paths.value, {
                        projectFile: projectFile.value,
                        target: target.value
                    });
                }
                case 'set_build_setting': {
                    const key = optionalStringArg(args, 'key');
                    const value = typeof args.value === 'string' ? args.value : undefined;
                    if (!key.ok || !key.value || value === undefined) {
                        return toolError('INVALID_ARGUMENTS', 'set_build_setting requires string "key" and "value"');
                    }
                    const projectFile = optionalStringArg(args, 'projectFile');
                    if (!projectFile.ok) { return projectFile.error; }
                    const target = optionalStringArg(args, 'target');
                    if (!target.ok) { return target.error; }
                    const configuration = optionalStringArg(args, 'configuration');
                    if (!configuration.ok) { return configuration.error; }
                    // Headless mode never has a human UI to confirm signing/entitlements/sandbox edits.
                    return setProjectBuildSetting(root, {
                        projectFile: projectFile.value,
                        target: target.value,
                        configuration: configuration.value,
                        key: key.value,
                        value,
                        allowSensitive: false
                    });
                }
                case 'validate': {
                    const projectFile = optionalStringArg(args, 'projectFile');
                    if (!projectFile.ok) { return projectFile.error; }
                    const checkXcodebuild = optionalBoolArg(args, 'checkXcodebuild');
                    if (!checkXcodebuild.ok) { return checkXcodebuild.error; }
                    return validateProject(root, {
                        projectFile: projectFile.value,
                        checkXcodebuild: checkXcodebuild.value === true,
                        signal
                    });
                }
            }
        },
        async syncProject(params: SyncRpcParams): Promise<ProjectSyncResult | AgentToolErrorResult> {
            return syncProjectFiles(root, {
                projectFile: params.projectFile,
                pruneMissing: params.pruneMissing === true
            });
        }
    };
}
