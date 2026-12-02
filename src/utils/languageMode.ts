// No vscode import: scripts/swiftpm-project-check.js loads this in plain Node.
import { execFile as execFileCallback } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

import { MANAGED_MANIFEST_MARKER } from '../generators/packageSwift';
import { compareVersions, detectSwiftToolsVersion } from './version';

const execFile = promisify(execFileCallback);

/** The first toolchain whose SourceKit-LSP was measured with VSXcode's build server. */
export const MINIMUM_SWIFT_VERSION = '6.4';

/**
 * How a workspace's files get their language support: from VSXcode's own SourceKit-LSP and build server, with nothing
 * written in the folder, or from the generated `Package.swift`, which the Swift extension's SourceKit-LSP serves.
 */
export type LanguageMode = 'package' | 'in-memory';

/** What logs, notices and the docs call `in-memory`; the docs describe it as the default, with no name of its own. */
export const OWN_SERVER_SUPPORT = "language support from VSXcode's own server";
/** What they call `package`: the generated `Package.swift`, its settings block and the Swift extension's server on it. */
export const FILE_BASED_SUPPORT = 'file-based language support';

/** The selected toolchain's SourceKit-LSP, which the in-memory mode starts. */
export interface LanguageToolchain {
    sourcekitLSP: string;
    swiftVersion: string;
}

/** The `Package.swift` in the workspace root: none, one VSXcode generated, or the user's own. */
export type RootManifest = 'none' | 'managed' | 'own';

/** A generated manifest carries the marker line; every version since 3.1.0 writes it. */
export function rootManifest(projectRoot: string): RootManifest {
    let contents: string;
    try {
        contents = fs.readFileSync(path.join(projectRoot, 'Package.swift'), 'utf8');
    } catch {
        return 'none';
    }
    return contents.split('\n').some((line) => line.trim() === MANAGED_MANIFEST_MARKER) ? 'managed' : 'own';
}

/** A toolchain the in-memory mode can use, or why the selected one can't be. */
export type ToolchainProbe = { toolchain: LanguageToolchain } | { unfit: string };

/** Asks the selected toolchain for Swift 6.4 or later and a sourcekit-lsp. Takes about 0.1 s. */
export async function probeLanguageToolchain(): Promise<ToolchainProbe> {
    const swiftVersion = await detectSwiftToolsVersion();
    if (!swiftVersion || compareVersions(swiftVersion, MINIMUM_SWIFT_VERSION) < 0) {
        return { unfit: `${OWN_SERVER_SUPPORT} needs Swift ${MINIMUM_SWIFT_VERSION} or later; the selected toolchain has ${swiftVersion ? `Swift ${swiftVersion}` : 'no readable Swift version'}` };
    }
    try {
        const { stdout } = await execFile('xcrun', ['--find', 'sourcekit-lsp'], { encoding: 'utf8' });
        return { toolchain: { sourcekitLSP: stdout.trim(), swiftVersion } };
    } catch (error) {
        return { unfit: `${OWN_SERVER_SUPPORT} needs sourcekit-lsp: ${(error as { message?: string }).message || String(error)}` };
    }
}

export interface LanguageModeDecision {
    mode: LanguageMode;
    /** The mode and the reason, for the log. */
    why: string;
    /** In in-memory mode, the toolchain to start. */
    toolchain?: LanguageToolchain;
}

/** Why the generated package may not be removed, or undefined; `swiftPMProjects` (each bundle read) is asked only for VSXcode's manifest. */
export function generatedPackageRemovalBlocked(manifest: RootManifest, swiftPMProjects: () => readonly string[]): string | undefined {
    if (manifest === 'none') {
        return 'the workspace root holds no Package.swift';
    }
    if (manifest === 'own') {
        return 'the Package.swift here is not one VSXcode generated';
    }
    const projects = swiftPMProjects();
    if (projects.length > 0) {
        return `${projects.join(', ')} ${projects.length === 1 ? 'was' : 'were'} generated from a Swift package, whose Package.swift, Package.resolved and .build are its own`;
    }
    return undefined;
}

export type ManifestDeletion = { outcome: 'deleted' } | { outcome: 'gone' } | { outcome: 'kept'; reason: string };

/** Re-asks the rule and deletes VSXcode's manifest synchronously, so nothing can change in between. */
export function deleteGeneratedManifest(projectRoot: string, swiftPMProjects: () => readonly string[]): ManifestDeletion {
    const manifest = rootManifest(projectRoot);
    if (manifest === 'none') {
        return { outcome: 'gone' };
    }
    const blocked = generatedPackageRemovalBlocked(manifest, swiftPMProjects);
    if (blocked) {
        return { outcome: 'kept', reason: blocked };
    }
    try {
        fs.rmSync(path.join(projectRoot, 'Package.swift'), { force: true });
        return { outcome: 'deleted' };
    } catch (error) {
        return { outcome: 'kept', reason: `it could not be deleted (${(error as { message?: string }).message || String(error)})` };
    }
}

/** VSXcode's own manifest in the root means package mode without asking the toolchain (`probe` undefined); otherwise the toolchain decides. */
export function decideLanguageMode(manifest: RootManifest, probe: ToolchainProbe | undefined): LanguageModeDecision {
    if (manifest === 'managed') {
        return { mode: 'package', why: `${FILE_BASED_SUPPORT}: the workspace root holds VSXcode's Package.swift` };
    }
    if (!probe) {
        return { mode: 'package', why: `${FILE_BASED_SUPPORT}: the toolchain was not asked` };
    }
    if ('unfit' in probe) {
        return { mode: 'package', why: `${FILE_BASED_SUPPORT}: ${probe.unfit}` };
    }
    const holds = manifest === 'own' ? "a Package.swift that is not VSXcode's" : 'no Package.swift';
    return {
        mode: 'in-memory',
        why: `${OWN_SERVER_SUPPORT}: the workspace root holds ${holds}, and the toolchain has Swift ${probe.toolchain.swiftVersion} and a sourcekit-lsp`,
        toolchain: probe.toolchain
    };
}
