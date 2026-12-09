// Live VS Code window tool backend (zero vscode imports; lazy-loads projectOps/headlessCore/schemes so package mode stays lean).
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { BuildTaskConfig, DestinationType } from '../types/interfaces';
import {
    buildConfigurationOf,
    configurationForProject,
    DEFAULT_BUILD_CONFIGURATION,
    derivedDataPathForScheme,
    getDestinationType,
    indexPathForWorkspace
} from '../utils/destination';
import { projectBundleNames, resolveProjectFile } from '../utils/projectFile';
import { currentXcodeToolchain } from '../utils/xcodeToolchain';
import { resolveEffectiveFormatConfigPath } from './formatConfig';
import { toolError } from './tools';
import type {
    AgentToolBackend,
    AgentToolErrorResult,
    AgentToolName,
    AgentToolResult,
    BuildToolResult,
    DiagnosticsResult,
    SelectResult,
    StatusResult,
    SyncRpcParams,
    TestListResult,
    TestRunToolResult
} from './tools';
import type { ProjectSyncResult } from './projectOps';
import type { HeadlessCoreOptions } from './headlessCore';

export interface LanguageSupportStatus {
    serving: boolean;
    targetCount: number;
    swiftVersion: string;
    moduleCachePath: string;
    productsRoot: string;
}

export interface AgentFormatInfo {
    enabled: boolean;
    binaryPath: string | null;
    configPath: string | null;
    profileMode: 'local' | 'global';
}

export interface AgentBuildRequest {
    config: BuildTaskConfig;
    forTesting: boolean;
    isTestTarget: boolean;
    waitIfBusy: boolean;
}

export interface AgentTestRunRequest {
    config: BuildTaskConfig;
    targets: string[];
    tests: string[];
    exclude: string[];
}

export interface SelectionChangedFields {
    seeded: boolean;
    projectChanged: boolean;
    schemeChanged: boolean;
    targetChanged: boolean;
    configurationChanged: boolean;
    destinationChanged: boolean;
}

export interface SensitiveSettingConfirmDetails {
    key: string;
    value: string;
    target?: string;
    configuration?: string;
    projectFile: string;
}

export interface WindowBridgeHost {
    readonly workspacePath: string;
    isTrusted(): boolean;
    getBuildConfig(): BuildTaskConfig | undefined;
    getLanguageStatus(): LanguageSupportStatus | undefined;
    runLspDiagnostics(filePaths: readonly string[], signal?: AbortSignal): Promise<DiagnosticsResult | undefined>;
    getFormatInfo(): AgentFormatInfo;
    runBuild(request: AgentBuildRequest, signal?: AbortSignal): Promise<BuildToolResult>;
    listTests(signal?: AbortSignal): Promise<TestListResult>;
    runTests(request: AgentTestRunRequest, signal?: AbortSignal): Promise<TestRunToolResult>;
    confirmSensitiveSetting(details: SensitiveSettingConfirmDetails): Promise<boolean>;
    applySelection(nextConfig: BuildTaskConfig, changed: SelectionChangedFields): Promise<void>;
    onProjectMutated(): void;
    readonly storageOverrides?: Pick<HeadlessCoreOptions, 'runsBaseDir' | 'derivedDataBaseDir' | 'indexBaseDir' | 'formatBaseDir'>;
}

const PLAIN_SETTING_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

function canonicalRealPath(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    try {
        const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
        return process.platform === 'darwin' ? real.normalize('NFC') : real;
    } catch {
        return process.platform === 'darwin' ? resolved.normalize('NFC') : resolved;
    }
}

function isWithinRoot(root: string, target: string): boolean {
    const r = process.platform === 'darwin' ? canonicalRealPath(root).toLowerCase() : canonicalRealPath(root);
    const t = process.platform === 'darwin' ? canonicalRealPath(target).toLowerCase() : canonicalRealPath(target);
    return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function toPosixRel(root: string, target: string): string {
    return path.relative(canonicalRealPath(root), canonicalRealPath(target)).split(path.sep).join('/');
}

function sameProjectRel(a: string | undefined, b: string | undefined): boolean {
    if (!a || !b) { return false; }
    const norm = (p: string): string => {
        const cleaned = p.replace(/\\/g, '/').replace(/\/+$/, '');
        const stripped = cleaned.replace(/\/project\.(pbxproj|xcproj)$/i, '');
        return process.platform === 'darwin' ? stripped.toLowerCase() : stripped;
    };
    return norm(a) === norm(b);
}

// Lazy module loaders keep package-mode startup free of parsers/schemes.js and buildServer/*.
function loadProjectOps(): typeof import('./projectOps') {
    return require('./projectOps') as typeof import('./projectOps');
}
function loadHeadlessCore(): typeof import('./headlessCore') {
    return require('./headlessCore') as typeof import('./headlessCore');
}
function loadRunRecords(): typeof import('../utils/runRecords') {
    return require('../utils/runRecords') as typeof import('../utils/runRecords');
}
function loadSimulator(): typeof import('../utils/simulator') {
    return require('../utils/simulator') as typeof import('../utils/simulator');
}
function loadSchemes(): typeof import('../parsers/schemes') {
    return require('../parsers/schemes') as typeof import('../parsers/schemes');
}
function loadBuildSettings(): typeof import('../parsers/buildSettings') {
    return require('../parsers/buildSettings') as typeof import('../parsers/buildSettings');
}
function loadTargets(): typeof import('../parsers/targets') {
    return require('../parsers/targets') as typeof import('../parsers/targets');
}
function loadProjectIndex(): typeof import('../parsers/projectIndex') {
    return require('../parsers/projectIndex') as typeof import('../parsers/projectIndex');
}
function loadProductName(): typeof import('../utils/productName') {
    return require('../utils/productName') as typeof import('../utils/productName');
}

interface ResolvedSelectionResult {
    config: BuildTaskConfig;
    isTestTarget: boolean;
    changed: SelectionChangedFields;
}

function resolveProjectBundlePath(
    root: string,
    requestedProjectFile: string | undefined,
    fallbackProjectFile: string | undefined
): { ok: true; bundlePath: string; projectFileRel: string; definitionPath: string; format: 'pbxproj' | 'xcproj'; contents: string }
    | { ok: false; error: AgentToolErrorResult } {
    const projectOps = loadProjectOps();
    const effectiveArg = requestedProjectFile ?? fallbackProjectFile;
    let bundlePath: string;

    if (effectiveArg !== undefined) {
        const candidate = path.isAbsolute(effectiveArg) ? effectiveArg : path.join(root, effectiveArg);
        let real: string;
        try {
            real = projectOps.resolveRealPath(candidate);
        } catch (error) {
            return { ok: false, error: toolError('WORKSPACE_ESCAPE', (error as Error).message) };
        }
        if (!isWithinRoot(root, real)) {
            return { ok: false, error: toolError('WORKSPACE_ESCAPE', `projectFile "${effectiveArg}" resolves outside workspace`) };
        }
        const base = path.basename(real);
        if ((base === 'project.pbxproj' || base === 'project.xcproj') && path.dirname(real).endsWith('.xcodeproj')) {
            real = path.dirname(real);
        }
        if (!fs.existsSync(real) || !real.endsWith('.xcodeproj')) {
            return { ok: false, error: toolError('PROJECT_NOT_FOUND', `Project bundle not found: ${effectiveArg}`) };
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
    const realDef = projectOps.resolveRealPath(def.path);
    if (!isWithinRoot(root, realDef)) {
        return { ok: false, error: toolError('WORKSPACE_ESCAPE', 'Project definition file resolves outside workspace') };
    }
    const contents = fs.readFileSync(realDef, 'utf8');
    const parsed = loadProjectIndex().readProject(contents);
    if (typeof parsed === 'string') {
        return { ok: false, error: toolError('PROJECT_UNREADABLE', parsed) };
    }
    return {
        ok: true,
        bundlePath,
        projectFileRel: toPosixRel(root, bundlePath),
        definitionPath: realDef,
        format: def.format,
        contents
    };
}

interface CleanDestination {
    destinationType: DestinationType;
    simulatorDevice: string;
    simulatorUdid: string;
    isPhysicalDevice: boolean | undefined;
    deviceIdentifier: string | undefined;
}

async function resolveCleanDestination(
    requested: string | undefined,
    baseConfig: BuildTaskConfig | undefined,
    supported: { ios: boolean; mac: boolean }
): Promise<{ ok: true; value: CleanDestination } | { ok: false; error: AgentToolErrorResult }> {
    const sim = loadSimulator();

    if (requested !== undefined) {
        const trimmed = requested.trim();
        const lower = trimmed.toLowerCase();
        if (lower === 'mac' || lower === 'my mac' || lower === 'macos') {
            return {
                ok: true,
                value: {
                    destinationType: 'mac',
                    simulatorDevice: 'My Mac',
                    simulatorUdid: '',
                    isPhysicalDevice: undefined,
                    deviceIdentifier: undefined
                }
            };
        }
        if (lower === 'simulator') {
            const sims = await sim.listAvailableSimulators();
            const picked = sims.find((s) => s.state === 'Booted')
                ?? sims.find((s) => s.name.includes('iPhone'))
                ?? sims[0];
            if (!picked) {
                return { ok: false, error: toolError('NO_DESTINATION', 'No available iOS simulator found') };
            }
            return {
                ok: true,
                value: {
                    destinationType: 'simulator',
                    simulatorDevice: picked.name,
                    simulatorUdid: picked.udid,
                    isPhysicalDevice: undefined,
                    deviceIdentifier: undefined
                }
            };
        }
        if (lower === 'device') {
            const devices = await sim.listPhysicalDevices();
            const picked = devices[0];
            if (!picked) {
                return { ok: false, error: toolError('NO_DESTINATION', 'No connected physical iOS device found') };
            }
            return {
                ok: true,
                value: {
                    destinationType: 'device',
                    simulatorDevice: picked.name,
                    simulatorUdid: picked.udid,
                    isPhysicalDevice: true,
                    deviceIdentifier: picked.deviceIdentifier
                }
            };
        }

        const sims = await sim.listAvailableSimulators();
        const simMatch = sims.find((s) => s.udid.toLowerCase() === lower || s.name.toLowerCase() === lower);
        if (simMatch) {
            return {
                ok: true,
                value: {
                    destinationType: 'simulator',
                    simulatorDevice: simMatch.name,
                    simulatorUdid: simMatch.udid,
                    isPhysicalDevice: undefined,
                    deviceIdentifier: undefined
                }
            };
        }
        const devices = await sim.listPhysicalDevices();
        const devMatch = devices.find(
            (d) => d.udid.toLowerCase() === lower
                || d.deviceIdentifier.toLowerCase() === lower
                || d.name.toLowerCase() === lower
        );
        if (devMatch) {
            return {
                ok: true,
                value: {
                    destinationType: 'device',
                    simulatorDevice: devMatch.name,
                    simulatorUdid: devMatch.udid,
                    isPhysicalDevice: true,
                    deviceIdentifier: devMatch.deviceIdentifier
                }
            };
        }
        return {
            ok: false,
            error: toolError('DESTINATION_NOT_FOUND', `Destination "${requested}" not found among available simulators or devices`)
        };
    }

    if (baseConfig) {
        const destType = getDestinationType(baseConfig);
        if (destType === 'mac') {
            return {
                ok: true,
                value: {
                    destinationType: 'mac',
                    simulatorDevice: baseConfig.simulatorDevice || 'My Mac',
                    simulatorUdid: '',
                    isPhysicalDevice: undefined,
                    deviceIdentifier: undefined
                }
            };
        }
        if (destType === 'device') {
            return {
                ok: true,
                value: {
                    destinationType: 'device',
                    simulatorDevice: baseConfig.simulatorDevice,
                    simulatorUdid: baseConfig.simulatorUdid,
                    isPhysicalDevice: true,
                    deviceIdentifier: baseConfig.deviceIdentifier
                }
            };
        }
        return {
            ok: true,
            value: {
                destinationType: 'simulator',
                simulatorDevice: baseConfig.simulatorDevice,
                simulatorUdid: baseConfig.simulatorUdid,
                isPhysicalDevice: undefined,
                deviceIdentifier: undefined
            }
        };
    }

    if (supported.mac && !supported.ios) {
        return {
            ok: true,
            value: {
                destinationType: 'mac',
                simulatorDevice: 'My Mac',
                simulatorUdid: '',
                isPhysicalDevice: undefined,
                deviceIdentifier: undefined
            }
        };
    }
    if (supported.ios) {
        const sims = await sim.listAvailableSimulators();
        const picked = sims.find((s) => s.state === 'Booted')
            ?? sims.find((s) => s.name.includes('iPhone'))
            ?? sims[0];
        if (picked) {
            return {
                ok: true,
                value: {
                    destinationType: 'simulator',
                    simulatorDevice: picked.name,
                    simulatorUdid: picked.udid,
                    isPhysicalDevice: undefined,
                    deviceIdentifier: undefined
                }
            };
        }
        if (supported.mac) {
            return {
                ok: true,
                value: {
                    destinationType: 'mac',
                    simulatorDevice: 'My Mac',
                    simulatorUdid: '',
                    isPhysicalDevice: undefined,
                    deviceIdentifier: undefined
                }
            };
        }
        return { ok: false, error: toolError('NO_DESTINATION', 'No available iOS simulator found for this iOS target') };
    }
    return {
        ok: true,
        value: {
            destinationType: 'mac',
            simulatorDevice: 'My Mac',
            simulatorUdid: '',
            isPhysicalDevice: undefined,
            deviceIdentifier: undefined
        }
    };
}

async function resolveEffectiveSelection(
    root: string,
    baseConfig: BuildTaskConfig | undefined,
    overrides: {
        projectFile?: string;
        scheme?: string;
        target?: string;
        configuration?: string;
        destination?: string;
    }
): Promise<{ ok: true; value: ResolvedSelectionResult } | { ok: false; error: AgentToolErrorResult }> {
    const proj = resolveProjectBundlePath(root, overrides.projectFile, baseConfig?.projectFile);
    if (!proj.ok) {
        return proj;
    }
    const { bundlePath, projectFileRel, contents } = proj;
    const projectChanged = baseConfig !== undefined && !sameProjectRel(baseConfig.projectFile, projectFileRel);
    const { parseNativeTargets, isTestTarget } = loadTargets();
    const { getBuildSettingsForTarget, getProjectBuildSettings, platformsSupported, projectConfigurationNames } = loadBuildSettings();
    const { readSchemeFiles } = loadSchemes();
    const { resolveProductName } = loadProductName();

    const nativeTargets = parseNativeTargets(contents);
    if (nativeTargets.length === 0) {
        return { ok: false, error: toolError('TARGET_NOT_FOUND', `No native targets found in ${projectFileRel}`) };
    }
    const targetByName = new Map(nativeTargets.map((t) => [t.name, t]));

    let username = '';
    try { username = os.userInfo().username; } catch { /* ignore */ }
    const schemeFiles = readSchemeFiles(bundlePath, username);
    const schemeNames = [...schemeFiles.keys()].sort();

    let target = overrides.target !== undefined ? targetByName.get(overrides.target) : undefined;
    if (overrides.target !== undefined && !target) {
        return { ok: false, error: toolError('TARGET_NOT_FOUND', `Target "${overrides.target}" not found in ${projectFileRel}`) };
    }

    let schemeName = overrides.scheme;
    if (schemeName !== undefined) {
        if (!schemeFiles.has(schemeName) && !targetByName.has(schemeName)) {
            return { ok: false, error: toolError('SCHEME_NOT_FOUND', `Scheme "${schemeName}" not found in ${projectFileRel}`) };
        }
    } else if (overrides.target !== undefined) {
        const baseSchemeMatchesTarget = !projectChanged
            && baseConfig?.schemeName !== undefined
            && (schemeFiles.get(baseConfig.schemeName)?.has(overrides.target) === true
                || (!schemeFiles.has(baseConfig.schemeName) && baseConfig.schemeName === overrides.target));
        if (baseSchemeMatchesTarget) {
            schemeName = baseConfig!.schemeName;
        } else {
            schemeName = schemeNames.find((s) => schemeFiles.get(s)?.has(overrides.target!)) ?? overrides.target;
        }
    } else if (!projectChanged && baseConfig?.schemeName && (schemeFiles.has(baseConfig.schemeName) || targetByName.has(baseConfig.schemeName))) {
        schemeName = baseConfig.schemeName;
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

    const schemeChanged = baseConfig !== undefined && baseConfig.schemeName !== schemeName;

    if (!target) {
        if (!projectChanged && !schemeChanged && baseConfig?.targetName && targetByName.has(baseConfig.targetName)) {
            target = targetByName.get(baseConfig.targetName);
        } else {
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
    }
    const resolvedTarget = target ?? nativeTargets[0];

    const parsedConfigs = projectConfigurationNames(contents);
    const configNames = parsedConfigs.length > 0 ? parsedConfigs : [DEFAULT_BUILD_CONFIGURATION];
    if (overrides.configuration !== undefined && !configNames.includes(overrides.configuration)) {
        return {
            ok: false,
            error: toolError('CONFIGURATION_NOT_FOUND', `Configuration "${overrides.configuration}" not found in ${projectFileRel}`)
        };
    }
    const preferredConfig = overrides.configuration
        ?? (!projectChanged && baseConfig ? buildConfigurationOf(baseConfig) : undefined);
    const configuration = configurationForProject(preferredConfig, configNames) ?? DEFAULT_BUILD_CONFIGURATION;

    const projectSettings = getProjectBuildSettings(contents, configuration);
    const targetSettings = getBuildSettingsForTarget(contents, resolvedTarget.buildConfigurationListId, configuration);
    const supported = platformsSupported(targetSettings, projectSettings);

    const dest = await resolveCleanDestination(overrides.destination, baseConfig, supported);
    if (!dest.ok) {
        return dest;
    }

    const nextConfig: BuildTaskConfig = {
        projectFile: projectFileRel,
        schemeName,
        targetName: resolvedTarget.name,
        productName: resolveProductName(contents, resolvedTarget, projectFileRel, configuration),
        simulatorDevice: dest.value.simulatorDevice,
        simulatorUdid: dest.value.simulatorUdid,
        destinationType: dest.value.destinationType,
        ...(dest.value.isPhysicalDevice ? { isPhysicalDevice: true } : {}),
        ...(dest.value.deviceIdentifier ? { deviceIdentifier: dest.value.deviceIdentifier } : {}),
        ...(baseConfig?.devBundleId ? { devBundleId: true } : {}),
        buildConfiguration: configuration
    };

    const destChanged = baseConfig === undefined
        || getDestinationType(baseConfig) !== nextConfig.destinationType
        || baseConfig.simulatorUdid !== nextConfig.simulatorUdid
        || baseConfig.simulatorDevice !== nextConfig.simulatorDevice
        || baseConfig.deviceIdentifier !== nextConfig.deviceIdentifier;

    return {
        ok: true,
        value: {
            config: nextConfig,
            isTestTarget: isTestTarget(resolvedTarget.productType),
            changed: {
                seeded: baseConfig === undefined,
                projectChanged,
                schemeChanged,
                targetChanged: baseConfig === undefined || baseConfig.targetName !== nextConfig.targetName,
                configurationChanged: baseConfig === undefined || buildConfigurationOf(baseConfig) !== configuration,
                destinationChanged: destChanged
            }
        }
    };
}

function destinationMatchesConfig(requested: string, config: BuildTaskConfig): boolean {
    const lower = requested.trim().toLowerCase();
    const activeType = getDestinationType(config);
    if (lower === 'mac' || lower === 'my mac' || lower === 'macos') {
        return activeType === 'mac';
    }
    if (lower === 'simulator') {
        return activeType === 'simulator';
    }
    if (lower === 'device') {
        return activeType === 'device';
    }
    return lower === (config.simulatorUdid || '').toLowerCase()
        || lower === (config.simulatorDevice || '').toLowerCase()
        || lower === (config.deviceIdentifier || '').toLowerCase();
}

export function createWindowToolBackend(host: WindowBridgeHost): AgentToolBackend {
    const root = canonicalRealPath(host.workspacePath);
    const storageRoot = path.resolve(host.workspacePath);
    let cachedHeadless: AgentToolBackend | undefined;
    let selectChain: Promise<void> = Promise.resolve();

    const getHeadless = (): AgentToolBackend => {
        if (!cachedHeadless) {
            cachedHeadless = loadHeadlessCore().createHeadlessBackend(root, {
                ...host.storageOverrides,
                storageWorkspacePath: storageRoot
            });
        }
        return cachedHeadless;
    };

    const requireTrusted = (operation: string): AgentToolErrorResult | undefined => {
        if (!host.isTrusted()) {
            return toolError(
                'WORKSPACE_UNTRUSTED',
                `Cannot run "${operation}" in an untrusted VS Code workspace. Trust the workspace first.`
            );
        }
        return undefined;
    };

    const handleStatus = async (args: Record<string, unknown>): Promise<StatusResult | AgentToolErrorResult> => {
        const projectFileArg = optionalStringArg(args, 'projectFile');
        if (!projectFileArg.ok) { return projectFileArg.error; }

        const config = host.getBuildConfig();
        const effectiveProjectFile = projectFileArg.value ?? config?.projectFile;
        let resolvedProjectFile: string | undefined;
        let format: 'pbxproj' | 'xcproj' | undefined;
        let projectError: string | undefined;
        let code: StatusResult['code'];
        if (effectiveProjectFile) {
            const resolved = resolveProjectBundlePath(root, effectiveProjectFile, undefined);
            if (resolved.ok) {
                resolvedProjectFile = resolved.projectFileRel;
                format = resolved.format;
            } else {
                if (projectFileArg.value !== undefined && resolved.error.code === 'WORKSPACE_ESCAPE') {
                    return resolved.error;
                }
                projectError = resolved.error.error;
                code = resolved.error.code;
            }
        } else {
            const bundles = projectBundleNames(root);
            if (bundles.length === 1) {
                resolvedProjectFile = bundles[0];
                const def = resolveProjectFile(path.join(root, bundles[0]));
                if (!('error' in def)) {
                    format = def.format;
                } else {
                    projectError = def.error === 'both'
                        ? `${bundles[0]} contains both project.pbxproj and project.xcproj`
                        : `${bundles[0]} has no project.pbxproj or project.xcproj`;
                    code = def.error === 'both' ? 'AMBIGUOUS_PROJECT' : 'PROJECT_NOT_FOUND';
                }
            }
        }

        const langStatus = host.getLanguageStatus();
        const formatInfo = host.getFormatInfo();
        const indexPath = indexPathForWorkspace(storageRoot, host.storageOverrides?.indexBaseDir);
        const moduleCachePath = langStatus?.moduleCachePath ?? path.join(indexPath, 'ModuleCache');
        const moduleCacheWarm = loadHeadlessCore().isImplicitModuleCacheWarm(moduleCachePath);
        const runRecords = loadRunRecords();
        const latestRuns = await runRecords.readLatestRunsIndex(storageRoot, host.storageOverrides?.runsBaseDir);
        const toolchain = currentXcodeToolchain();

        const swiftFormatConfigPath = formatInfo.configPath
            ?? resolveEffectiveFormatConfigPath(root, host.storageOverrides?.formatBaseDir);

        const reportedProjectFile = resolvedProjectFile
            ?? (projectFileArg.value === undefined ? config?.projectFile : undefined);
        const configMatchesProject = config !== undefined
            && (projectFileArg.value === undefined
                || (resolvedProjectFile !== undefined && sameProjectRel(resolvedProjectFile, config.projectFile)));

        return {
            ok: true,
            mode: 'window',
            workspacePath: root,
            ...(reportedProjectFile ? { projectFile: reportedProjectFile } : {}),
            ...(format ? { format } : {}),
            ...(configMatchesProject && config.schemeName ? { scheme: config.schemeName } : {}),
            ...(configMatchesProject && config.targetName ? { target: config.targetName } : {}),
            ...(configMatchesProject ? { configuration: buildConfigurationOf(config) } : {}),
            ...(configMatchesProject ? { destination: runRecords.runDestinationFromConfig(config) } : {}),
            ...(configMatchesProject ? { devBundleId: config.devBundleId === true } : {}),
            ...(configMatchesProject && config.schemeName
                ? { derivedDataPath: derivedDataPathForScheme(storageRoot, config.schemeName, host.storageOverrides?.derivedDataBaseDir) }
                : {}),
            indexPath,
            moduleCacheWarm,
            ...(langStatus ? { languageServer: langStatus } : {}),
            ...(runRecords.formatXcodeVersion(toolchain) ? { xcodeVersion: runRecords.formatXcodeVersion(toolchain) } : {}),
            ...(langStatus?.swiftVersion ? { swiftVersion: langStatus.swiftVersion } : {}),
            swiftFormatConfigPath,
            ...(latestRuns ? { latestRuns } : {}),
            ...(projectError ? { projectError } : {}),
            ...(code ? { code } : {})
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

        // Reject escaping projectFile before the LSP short-circuit.
        if (projectFileArg.value !== undefined) {
            const checked = resolveProjectBundlePath(root, projectFileArg.value, undefined);
            if (!checked.ok) {
                return checked.error;
            }
        }

        const activeConfig = host.getBuildConfig();
        const overridesDiffer = Boolean(
            (projectFileArg.value !== undefined && (!activeConfig || !sameProjectRel(projectFileArg.value, activeConfig.projectFile)))
            || (configArg.value !== undefined && (!activeConfig || configArg.value !== buildConfigurationOf(activeConfig)))
            || (destArg.value !== undefined && (!activeConfig || !destinationMatchesConfig(destArg.value, activeConfig)))
            || (schemeArg.value !== undefined && (!activeConfig || schemeArg.value !== activeConfig.schemeName))
        );

        const langStatus = host.getLanguageStatus();
        if (!overridesDiffer && langStatus?.serving) {
            const liveResult = await host.runLspDiagnostics(filesArg.value, signal);
            if (liveResult !== undefined) {
                return liveResult;
            }
        }

        const untrusted = requireTrusted('diagnostics');
        if (untrusted) {
            return untrusted;
        }
        const sameProject = activeConfig !== undefined
            && (projectFileArg.value === undefined || sameProjectRel(projectFileArg.value, activeConfig.projectFile));
        const fallbackArgs: Record<string, unknown> = { ...args };
        if (activeConfig) {
            if (fallbackArgs.projectFile === undefined && activeConfig.projectFile) {
                fallbackArgs.projectFile = activeConfig.projectFile;
            }
            if (sameProject) {
                if (fallbackArgs.scheme === undefined && activeConfig.schemeName) {
                    fallbackArgs.scheme = activeConfig.schemeName;
                }
                if (fallbackArgs.configuration === undefined) {
                    fallbackArgs.configuration = buildConfigurationOf(activeConfig);
                }
                if (fallbackArgs.destination === undefined) {
                    // Forward the symbolic DestinationType only (never a stale simulator UDID or unplugged device ID).
                    fallbackArgs.destination = getDestinationType(activeConfig);
                }
            }
        }
        const fallback = (await getHeadless().callTool('diagnostics', fallbackArgs, signal)) as DiagnosticsResult;
        if (fallback.ok) {
            const reason = overridesDiffer
                ? 'Explicit project/scheme/configuration/destination override differed from active VS Code selection; ran headless swiftc -frontend.'
                : 'VSXcode in-memory SourceKit-LSP is not currently serving (package mode or still starting); fell back to headless swiftc -frontend.';
            return {
                ...fallback,
                warnings: [reason, ...fallback.warnings]
            };
        }
        return fallback;
    };

    const handleBuild = async (
        args: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<BuildToolResult> => {
        const untrusted = requireTrusted('build');
        if (untrusted) { return untrusted; }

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

        const resolved = await resolveEffectiveSelection(root, host.getBuildConfig(), {
            projectFile: projectFileArg.value,
            scheme: schemeArg.value,
            target: targetArg.value,
            configuration: configArg.value,
            destination: destArg.value
        });
        if (!resolved.ok) {
            return resolved.error;
        }
        if (signal?.aborted) {
            return toolError('CANCELLED', 'Build request was cancelled before starting');
        }

        return host.runBuild(
            {
                config: resolved.value.config,
                forTesting: forTestingArg.value === true,
                isTestTarget: resolved.value.isTestTarget,
                waitIfBusy: waitIfBusyArg.value !== false
            },
            signal
        );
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

        if (projectFileArg.value !== undefined) {
            const checked = resolveProjectBundlePath(root, projectFileArg.value, undefined);
            if (!checked.ok) {
                return checked.error;
            }
        }

        const activeConfig = host.getBuildConfig();
        const differentProject = projectFileArg.value !== undefined
            && (!activeConfig || !sameProjectRel(projectFileArg.value, activeConfig.projectFile));

        if (action === 'list') {
            // Read-only test listing is allowed in untrusted workspaces.
            if (!activeConfig || differentProject) {
                return (await getHeadless().callTool('test', args, signal)) as TestListResult;
            }
            return host.listTests(signal);
        }

        const untrusted = requireTrusted('test');
        if (untrusted) { return untrusted; }

        if (signal?.aborted) {
            return toolError('CANCELLED', 'Test request was cancelled before starting');
        }

        // Avoid matching the window's Testing tree against a different or unconfigured project.
        if (!activeConfig || differentProject) {
            return (await getHeadless().callTool('test', args, signal)) as TestRunToolResult;
        }

        const resolved = await resolveEffectiveSelection(root, activeConfig, {
            projectFile: projectFileArg.value,
            scheme: schemeArg.value,
            destination: destArg.value
        });
        if (!resolved.ok) {
            return resolved.error;
        }
        if (signal?.aborted) {
            return toolError('CANCELLED', 'Test request was cancelled before starting');
        }

        return host.runTests(
            {
                config: resolved.value.config,
                targets: targetsArg.value ?? [],
                tests: testsArg.value ?? [],
                exclude: excludeArg.value ?? []
            },
            signal
        );
    };

    const handleSelect = async (
        args: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<SelectResult> => {
        const untrusted = requireTrusted('select');
        if (untrusted) { return untrusted; }

        const projectFileArg = optionalStringArg(args, 'projectFile');
        if (!projectFileArg.ok) { return projectFileArg.error; }
        const schemeArg = optionalStringArg(args, 'scheme');
        if (!schemeArg.ok) { return schemeArg.error; }
        const configArg = optionalStringArg(args, 'configuration');
        if (!configArg.ok) { return configArg.error; }
        const destArg = optionalStringArg(args, 'destination');
        if (!destArg.ok) { return destArg.error; }

        if (
            projectFileArg.value === undefined
            && schemeArg.value === undefined
            && configArg.value === undefined
            && destArg.value === undefined
        ) {
            return toolError('INVALID_ARGUMENTS', 'select requires at least one of projectFile, scheme, configuration, or destination');
        }
        if (signal?.aborted) {
            return toolError('CANCELLED', 'Select request was cancelled');
        }

        // Serialize select calls so concurrent destination + configuration updates never overwrite each other.
        let releaseSelect!: () => void;
        const myTurn = new Promise<void>((resolve) => { releaseSelect = resolve; });
        const previousSelect = selectChain;
        selectChain = previousSelect.then(() => myTurn);
        try {
            if (signal) {
                let onSelectAbort: (() => void) | undefined;
                try {
                    await Promise.race([
                        previousSelect,
                        new Promise<void>((resolve) => {
                            if (signal.aborted) {
                                resolve();
                                return;
                            }
                            onSelectAbort = () => resolve();
                            signal.addEventListener('abort', onSelectAbort, { once: true });
                        })
                    ]);
                } finally {
                    if (onSelectAbort) {
                        signal.removeEventListener('abort', onSelectAbort);
                    }
                }
            } else {
                await previousSelect;
            }
            if (signal?.aborted) {
                return toolError('CANCELLED', 'Select request was cancelled');
            }
            const resolved = await resolveEffectiveSelection(root, host.getBuildConfig(), {
                projectFile: projectFileArg.value,
                scheme: schemeArg.value,
                configuration: configArg.value,
                destination: destArg.value
            });
            if (!resolved.ok) {
                return resolved.error;
            }
            if (signal?.aborted) {
                return toolError('CANCELLED', 'Select request was cancelled');
            }

            const { config: nextConfig, changed } = resolved.value;
            await host.applySelection(nextConfig, changed);

            return {
                ok: true,
                projectFile: nextConfig.projectFile,
                scheme: nextConfig.schemeName,
                target: nextConfig.targetName,
                configuration: buildConfigurationOf(nextConfig),
                destination: loadRunRecords().runDestinationFromConfig(nextConfig)
            };
        } finally {
            releaseSelect();
        }
    };

    const handleSetBuildSetting = async (
        args: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<AgentToolResult> => {
        const untrusted = requireTrusted('set_build_setting');
        if (untrusted) { return untrusted; }

        const keyArg = optionalStringArg(args, 'key');
        const value = typeof args.value === 'string' ? args.value : undefined;
        if (!keyArg.ok || !keyArg.value || value === undefined) {
            return toolError('INVALID_ARGUMENTS', 'set_build_setting requires string "key" and "value"');
        }
        const projectFileArg = optionalStringArg(args, 'projectFile');
        if (!projectFileArg.ok) { return projectFileArg.error; }
        const targetArg = optionalStringArg(args, 'target');
        if (!targetArg.ok) { return targetArg.error; }
        const configArg = optionalStringArg(args, 'configuration');
        if (!configArg.ok) { return configArg.error; }

        const key = keyArg.value;
        if (!PLAIN_SETTING_KEY.test(key)) {
            return toolError(
                'INVALID_SETTING_KEY',
                `Invalid build setting key "${key}": must be a plain identifier matching /^[A-Za-z_][A-Za-z0-9_]*$/`
            );
        }

        // Validate project resolution & workspace boundary BEFORE showing any confirmation modal.
        const projectCheck = resolveProjectBundlePath(root, projectFileArg.value, undefined);
        if (!projectCheck.ok) {
            return projectCheck.error;
        }

        const projectOps = loadProjectOps();
        let allowSensitive = false;
        if (projectOps.isSensitiveBuildSetting(key)) {
            if (signal?.aborted) {
                return toolError('CANCELLED', 'Request was cancelled before confirmation');
            }
            const confirmDetails: SensitiveSettingConfirmDetails = {
                key,
                value,
                target: targetArg.value,
                configuration: configArg.value,
                projectFile: projectCheck.projectFileRel
            };
            const confirmOutcome = await (async (): Promise<{ cancelled: true } | { cancelled: false; approved: boolean }> => {
                const confirmPromise = Promise.resolve().then(() => host.confirmSensitiveSetting(confirmDetails));
                // Swallow any late rejection if signal aborted first so Node never raises an unhandled rejection.
                confirmPromise.catch(() => undefined);
                if (!signal) {
                    return { cancelled: false, approved: await confirmPromise };
                }
                let onConfirmAbort: (() => void) | undefined;
                try {
                    return await Promise.race([
                        confirmPromise.then((approved) => ({ cancelled: false as const, approved })),
                        new Promise<{ cancelled: true }>((resolve) => {
                            if (signal.aborted) {
                                resolve({ cancelled: true });
                                return;
                            }
                            onConfirmAbort = () => resolve({ cancelled: true });
                            signal.addEventListener('abort', onConfirmAbort, { once: true });
                        })
                    ]);
                } finally {
                    if (onConfirmAbort) {
                        signal.removeEventListener('abort', onConfirmAbort);
                    }
                }
            })();
            if (confirmOutcome.cancelled || signal?.aborted) {
                return toolError('CANCELLED', 'Request was cancelled while awaiting confirmation');
            }
            if (!confirmOutcome.approved) {
                return toolError(
                    'USER_DECLINED',
                    `User declined modifying sensitive build setting "${key}"`
                );
            }
            allowSensitive = true;
        }

        const result = await projectOps.setProjectBuildSetting(root, {
            projectFile: projectFileArg.value,
            target: targetArg.value,
            configuration: configArg.value,
            key,
            value,
            allowSensitive
        });
        if (result.ok && result.changed) {
            host.onProjectMutated();
        }
        return result;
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
                    return loadProjectOps().inspectProject(root, {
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
                    return handleSelect(args, signal);
                case 'which_targets': {
                    const paths = optionalStringArrayArg(args, 'paths');
                    if (!paths.ok || !paths.value || paths.value.length === 0) {
                        return toolError('INVALID_ARGUMENTS', 'which_targets requires a non-empty "paths" string array');
                    }
                    const projectFile = optionalStringArg(args, 'projectFile');
                    if (!projectFile.ok) { return projectFile.error; }
                    return loadProjectOps().whichTargets(root, paths.value, { projectFile: projectFile.value });
                }
                case 'add_files': {
                    const untrusted = requireTrusted('add_files');
                    if (untrusted) { return untrusted; }
                    const paths = optionalStringArrayArg(args, 'paths');
                    if (!paths.ok || !paths.value || paths.value.length === 0) {
                        return toolError('INVALID_ARGUMENTS', 'add_files requires a non-empty "paths" string array');
                    }
                    const projectFile = optionalStringArg(args, 'projectFile');
                    if (!projectFile.ok) { return projectFile.error; }
                    const target = optionalStringArg(args, 'target');
                    if (!target.ok) { return target.error; }
                    const result = await loadProjectOps().addProjectFiles(root, paths.value, {
                        projectFile: projectFile.value,
                        target: target.value
                    });
                    if (result.ok && result.changed) {
                        host.onProjectMutated();
                    }
                    return result;
                }
                case 'set_build_setting':
                    return handleSetBuildSetting(args, signal);
                case 'validate': {
                    const projectFile = optionalStringArg(args, 'projectFile');
                    if (!projectFile.ok) { return projectFile.error; }
                    const checkXcodebuild = optionalBoolArg(args, 'checkXcodebuild');
                    if (!checkXcodebuild.ok) { return checkXcodebuild.error; }
                    if (checkXcodebuild.value === true) {
                        const untrusted = requireTrusted('validate (checkXcodebuild)');
                        if (untrusted) { return untrusted; }
                    }
                    return loadProjectOps().validateProject(root, {
                        projectFile: projectFile.value,
                        checkXcodebuild: checkXcodebuild.value === true,
                        signal
                    });
                }
            }
        },
        async syncProject(params: SyncRpcParams): Promise<ProjectSyncResult | AgentToolErrorResult> {
            const untrusted = requireTrusted('sync');
            if (untrusted) { return untrusted; }
            const result = await loadProjectOps().syncProjectFiles(root, {
                projectFile: params.projectFile,
                pruneMissing: params.pruneMissing === true
            });
            if (result.ok && result.changed) {
                host.onProjectMutated();
            }
            return result;
        }
    };
}
