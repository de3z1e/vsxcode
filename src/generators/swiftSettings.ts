import * as path from 'path';
import type { BuildSettings, SwiftFlagModel, SwiftSettingsInput } from '../types/interfaces';
import type { SwiftSettingFlagRow } from '../types/swiftSettingFlags';
import {
    SWIFT_SETTING_FLAG_ROWS,
    APPROACHABLE_CONCURRENCY_SETTING,
    KNOWN_IGNORED_SWIFT_SETTINGS
} from '../types/swiftSettingFlags';
import { mergeWithInherited } from '../parsers/buildSettings';
import { parseListValue } from '../parsers/base';
import { INHERITED, SettingScope } from '../parsers/settingScope';
import { compareVersions } from '../utils/version';

/** SWIFT_VERSION as Xcode resolves it: the target's, else the project's. */
function resolveSwiftVersion(
    targetSettings: BuildSettings | null,
    projectSettings: BuildSettings | null
): string | undefined {
    return targetSettings?.swiftVersion || projectSettings?.swiftVersion;
}

/**
 * Swift language major, resolved target → project → toolchain. Returns `NaN` verbatim: the
 * version gate relies on `NaN < 6` being false and `extension.ts` substitutes '5' for momc.
 */
export function effectiveSwiftMajor(
    targetSettings: BuildSettings | null,
    projectSettings: BuildSettings | null,
    fallbackSwiftVersion: string
): number {
    const version = resolveSwiftVersion(targetSettings, projectSettings) || fallbackSwiftVersion;
    return parseInt(version.split('.')[0], 10);
}

/**
 * The language version as Xcode hands it to `-swift-version`: `5.0` is `5`. Never the toolchain fallback — that would
 * declare a language mode the project never asked for.
 */
function resolveLanguageVersion(swiftVersion: string | undefined): string | undefined {
    if (!swiftVersion) {
        return undefined;
    }
    // 4.2 is its own mode; truncating to the major would silently compile as 4.
    if (swiftVersion.startsWith('4.2')) {
        return '4.2';
    }
    const major = parseInt(swiftVersion.split('.')[0], 10);
    return isNaN(major) ? undefined : String(major);
}

function escapeSwiftString(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
}

function unsafeFlags(flags: string[]): string {
    return `.unsafeFlags([${flags.map((flag) => `"${escapeSwiftString(flag)}"`).join(', ')}])`;
}

/**
 * Falls back to `.unsafeFlags` whenever the first-class factory postdates the manifest's
 * tools-version; availability comes from PackageDescription's shipped .swiftinterface.
 */
function flagsToSwiftSetting(flags: string[], toolsVersion: string): string {
    const atLeast = (version: string) => compareVersions(toolsVersion, version) >= 0;
    const [first, second] = flags;

    if (flags.length === 2 && first === '-enable-upcoming-feature' && atLeast('5.8')) {
        return `.enableUpcomingFeature("${escapeSwiftString(second)}")`;
    }
    if (flags.length === 2 && first === '-enable-experimental-feature' && atLeast('5.8')) {
        return `.enableExperimentalFeature("${escapeSwiftString(second)}")`;
    }
    if (flags.length === 2 && first === '-Werror' && atLeast('6.2')) {
        return `.treatWarning("${escapeSwiftString(second)}", as: .error)`;
    }
    if (flags.length === 2 && first === '-Wwarning' && atLeast('6.2')) {
        return `.treatWarning("${escapeSwiftString(second)}", as: .warning)`;
    }
    if (flags.length === 1) {
        if (first === '-default-isolation=MainActor' && atLeast('6.2')) {
            return '.defaultIsolation(MainActor.self)';
        }
        // The :migrate variant has no first-class form, so it stays on unsafeFlags.
        if (first === '-strict-memory-safety' && atLeast('6.2')) {
            return '.strictMemorySafety()';
        }
        if (first === '-cxx-interoperability-mode=default' && atLeast('5.9')) {
            return '.interoperabilityMode(.Cxx)';
        }
        if (first === '-warnings-as-errors' && atLeast('6.2')) {
            return '.treatAllWarnings(as: .error)';
        }
    }
    return unsafeFlags(flags);
}

/** A raw value as text: a list becomes `(a, b)`, the list-literal form the scalar rows never match. */
function scalarForm(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? `(${value.join(', ')})` : value;
}

/** Target value wins, else the project's — the scalar half of `$(inherited)`. An empty
 *  target value falls through rather than suppressing the project's, matching Xcode. */
function resolveRawSetting(
    projectSettings: BuildSettings | null,
    targetSettings: BuildSettings | null,
    key: string
): string | undefined {
    return scalarForm(targetSettings?.raw?.[key]) || scalarForm(projectSettings?.raw?.[key]);
}

/** Xcode's editor writes list values as `"$(inherited) Unsafe"`, so the project's items merge
 *  in rather than the whole setting being discarded by the scalar `$(` guard. */
function listItemsForRow(
    row: SwiftSettingFlagRow,
    projectSettings: BuildSettings | null,
    targetSettings: BuildSettings | null
): string[] {
    const parse = (value: string | string[] | undefined) => (value === undefined ? undefined : parseListValue(value));
    const merged = mergeWithInherited(
        parse(projectSettings?.raw?.[row.setting]),
        parse(targetSettings?.raw?.[row.setting])
    );
    return merged.filter((item) => item.length > 0 && !item.includes('$('));
}

/** Flags one row contributes, or [] when its value maps to nothing. */
function flagsForRow(row: SwiftSettingFlagRow, value: string): string[][] {
    const mapped = row.values[value.toUpperCase()];
    if (mapped) {
        return mapped.length > 0 ? [mapped] : [];
    }
    return row.otherwise && row.otherwise.length > 0 ? [row.otherwise] : [];
}

/** The Swift flags the settings ask for, as plain values; `$(…)` references are taken as given, never evaluated here. */
export function swiftFlagModel({
    projectSettings,
    targetSettings,
    fallbackSwiftVersion,
    logger
}: Pick<SwiftSettingsInput, 'projectSettings' | 'targetSettings' | 'fallbackSwiftVersion' | 'logger'>): SwiftFlagModel {
    const conditions = mergeWithInherited(
        projectSettings?.swiftActiveCompilationConditions,
        targetSettings?.swiftActiveCompilationConditions
    ).filter((condition) => condition !== '$(inherited)' && condition.length > 0);

    const otherFlags = mergeWithInherited(projectSettings?.otherSwiftFlags, targetSettings?.otherSwiftFlags)
        .filter((flag) => flag !== '$(inherited)' && flag.length > 0);

    // ── Table-driven settings, in declaration order so output is deterministic ──
    const tableFlags: string[][] = [];
    const swiftMajor = effectiveSwiftMajor(targetSettings, projectSettings, fallbackSwiftVersion);
    const umbrellaValue = resolveRawSetting(projectSettings, targetSettings, APPROACHABLE_CONCURRENCY_SETTING);
    const umbrellaOn = (umbrellaValue || 'NO').toUpperCase() === 'YES';

    for (const row of SWIFT_SETTING_FLAG_ROWS) {
        // Xcode consults these only below language mode 6, which already implies them.
        if (row.v45Only && !(swiftMajor < 6)) {
            continue;
        }

        if (row.listFlag) {
            for (const item of listItemsForRow(row, projectSettings, targetSettings)) {
                tableFlags.push([row.listFlag, item]);
            }
            continue;
        }

        const explicit = resolveRawSetting(projectSettings, targetSettings, row.setting);
        if (explicit !== undefined && explicit.includes('$(')) {
            logger?.(`[swiftSettings] ${row.setting} left unresolved ("${explicit}") — skipped`);
            continue;
        }

        // Table defaults are pre-resolved, so an absent setting still lands on Xcode's value.
        const value = explicit ?? (row.umbrella && umbrellaOn ? 'YES' : row.defaultValue);
        if (value.length === 0) {
            continue;
        }

        tableFlags.push(...flagsForRow(row, value));
    }

    return {
        languageVersion: resolveLanguageVersion(resolveSwiftVersion(targetSettings, projectSettings)),
        conditions,
        otherFlags,
        tableFlags
    };
}

/** GCC_PREPROCESSOR_DEFINITIONS, the project's and the target's merged, without the two that Xcode's templates and CocoaPods add. */
function preprocessorDefinitions(projectSettings: BuildSettings | null, targetSettings: BuildSettings | null): string[] {
    return mergeWithInherited(projectSettings?.gccPreprocessorDefinitions, targetSettings?.gccPreprocessorDefinitions).filter(
        (d) => d !== '$(inherited)' && d !== 'DEBUG=1' && !d.startsWith('COCOAPODS=') && d.length > 0
    );
}

/** The Swift entries of settings that are already evaluated; generateTargetSettings is the manifest's way in. */
export function generateSwiftSettings({
    projectSettings,
    targetSettings,
    configurationName,
    fallbackSwiftVersion,
    toolsVersion,
    logger,
    reportedSettings = new Set<string>()
}: SwiftSettingsInput): string[] {
    const settings: string[] = [];
    const model = swiftFlagModel({ projectSettings, targetSettings, fallbackSwiftVersion, logger });

    if (model.languageVersion) {
        settings.push(`.swiftLanguageMode(${model.languageVersion === '4.2' ? '.v4_2' : `.v${model.languageVersion}`})`);
    }

    for (const condition of model.conditions) {
        if (condition !== 'DEBUG') {
            settings.push(`.define("${condition}")`);
        }
    }

    if (model.conditions.includes('DEBUG') && configurationName === 'Debug') {
        settings.push(`.define("DEBUG", .when(configuration: .debug))`);
    }

    for (const def of preprocessorDefinitions(projectSettings, targetSettings)) {
        // One with a value is a C setting (generateTargetSettings): Swift settings have no such form, and SwiftPM refuses a manifest that uses it.
        if (!def.includes('=')) {
            settings.push(`.define("${def}")`);
        }
    }

    if (model.otherFlags.length > 0) {
        settings.push(unsafeFlags(model.otherFlags));
    }

    for (const group of model.tableFlags) {
        settings.push(flagsToSwiftSetting(group, toolsVersion));
    }

    if (logger) {
        const handled = new Set<string>([APPROACHABLE_CONCURRENCY_SETTING, ...SWIFT_SETTING_FLAG_ROWS.map((row) => row.setting)]);
        for (const source of [projectSettings, targetSettings]) {
            for (const key of Object.keys(source?.raw ?? {})) {
                if (!key.startsWith('SWIFT_') || handled.has(key) || KNOWN_IGNORED_SWIFT_SETTINGS.has(key)) {
                    continue;
                }
                if (reportedSettings.has(key)) {
                    continue;
                }
                reportedSettings.add(key);
                logger(`[swiftSettings] ${key} has no flag mapping — not forwarded to Package.swift`);
            }
        }
    }

    return settings;
}

export interface TargetSettingsInput extends SwiftSettingsInput {
    /** What Xcode itself sets for the evaluation: the target's name, the project's folder, the destination's SDK folder (undefined when no Xcode is selected). */
    targetName: string;
    projectDir: string;
    sdkPath: string | undefined;
    /** The target's folder, from which SwiftPM reads a header search path. */
    targetDir: string;
}

export interface TargetSettings {
    swiftSettings: string[];
    cSettings: string[];
}

function isWithin(root: string, folder: string): boolean {
    const relative = path.relative(root, folder);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The target's own header search paths as SwiftPM takes them: unquoted, evaluated, relative to the target's folder.
 * SwiftPM refuses a manifest for a `$(…)` left as text, and a build for a path outside the package, so a path that
 * names a setting defined nowhere, or that lands outside the project's folder, is left out.
 */
function headerSearchPathSettings(
    scope: SettingScope,
    targetSettings: BuildSettings | null,
    projectDir: string,
    targetDir: string,
    logger: ((message: string) => void) | undefined
): string[] {
    const paths: string[] = [];
    for (const entry of targetSettings?.headerSearchPaths ?? []) {
        const expanded = scope.listItem(entry.replace(/^"(.*)"$/, '$1'), ['HEADER_SEARCH_PATHS']);
        if (!expanded.complete) {
            logger?.(`[cSettings] header search path "${entry}" names a setting the project file doesn't define; left out`);
            continue;
        }
        for (const item of expanded.items) {
            const text = item.replace(/^"(.*)"$/, '$1');
            if (text.length === 0 || text === INHERITED) {
                continue;
            }
            // SwiftPM reads a relative path from the target's folder; an absolute one is Xcode's, and is rewritten from there.
            const folder = path.resolve(targetDir, text);
            if (!isWithin(projectDir, folder)) {
                logger?.(`[cSettings] header search path "${entry}" lies outside the project's folder, which SwiftPM refuses; left out`);
                continue;
            }
            paths.push(path.isAbsolute(text) ? path.relative(targetDir, folder) || '.' : text);
        }
    }
    return paths.map((folder) => `.headerSearchPath("${escapeSwiftString(folder)}")`);
}

/**
 * A target's Swift and C settings for the manifest, from its build settings as Xcode evaluates them: SwiftPM refuses
 * a whole manifest for one entry it does not take, a `$(…)` reference left as text among them. A definition with a
 * value is a C setting, which a Swift target's compiler gets as `-Xcc -D`; one whose value holds a quote or a
 * backslash is left out, since SwiftPM does not pass a backslash on whole.
 */
export function generateTargetSettings(input: TargetSettingsInput): TargetSettings {
    const { projectSettings, targetSettings, targetName, projectDir, sdkPath, targetDir, logger } = input;
    const known = new Map([['TARGET_NAME', targetName], ['SRCROOT', projectDir], ['PROJECT_DIR', projectDir]]);
    if (sdkPath) {
        known.set('SDKROOT', sdkPath);
    }
    const scope = new SettingScope(targetSettings, projectSettings, known);
    const evaluatedProject = scope.evaluated(projectSettings);
    const evaluatedTarget = scope.evaluated(targetSettings);

    const swiftSettings = generateSwiftSettings({ ...input, projectSettings: evaluatedProject, targetSettings: evaluatedTarget });

    const cSettings: string[] = [];
    for (const definition of preprocessorDefinitions(evaluatedProject, evaluatedTarget)) {
        const equals = definition.indexOf('=');
        if (equals <= 0) {
            continue;
        }
        const name = definition.slice(0, equals);
        const value = definition.slice(equals + 1);
        if (/["\\]/.test(value)) {
            logger?.(`[cSettings] the definition of ${name} is left out: its value holds a quote or a backslash, which SwiftPM does not pass on whole`);
            continue;
        }
        cSettings.push(`.define("${escapeSwiftString(name)}", to: "${escapeSwiftString(value)}")`);
    }
    cSettings.push(...headerSearchPathSettings(scope, targetSettings, projectDir, targetDir, logger));

    // A `$(…)` the evaluation leaves as text (an `$(inherited)` no list merge took) makes SwiftPM refuse the whole manifest.
    const accepted = (entries: string[], kind: string): string[] => entries.filter((entry) => {
        if (!entry.includes('$(')) {
            return true;
        }
        logger?.(`[${kind}] ${entry} is left out: it still holds a build-setting reference, which SwiftPM refuses`);
        return false;
    });
    return { swiftSettings: accepted(swiftSettings, 'swiftSettings'), cSettings: accepted(cSettings, 'cSettings') };
}
