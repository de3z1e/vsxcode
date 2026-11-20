// No vscode import: scripts/build-server-check.js runs this in plain Node.
import * as fs from 'fs';
import * as path from 'path';

import type { BuildServerTarget } from './server';

/**
 * The manifests of the workspace's packages, served to SourceKit-LSP as targets of their own with the arguments SwiftPM
 * checks a manifest with (measured with `swift package dump-package -v`, Xcode 27.2). Such a target is tagged not
 * buildable: SourceKit-LSP then neither prepares nor indexes it in the background, and still answers in the file.
 */

/** The manifest a package folder holds; a manifest for a version of the tools (`Package@swift-6.0.swift`) is not served. */
export const MANIFEST_NAME = 'Package.swift';
/** Where PackageDescription's own minimum can't be read: a plain manifest type-checks with it as well (measured). */
export const FALLBACK_MINIMUM = '10.15';

/** The walk's test for a package's manifest (`walkTargetDirectory`), shared by every caller. */
export function isPackageManifest(name: string, isDirectory: boolean): boolean {
    return !isDirectory && name === MANIFEST_NAME;
}

/** The folders of the manifests the walk found, relative to the workspace folder and sorted; its own manifest is left out. */
export function packageFolders(workspaceFolder: string, manifests: readonly string[]): string[] {
    const folders = new Set<string>();
    for (const manifest of manifests) {
        const folder = path.relative(workspaceFolder, path.dirname(manifest));
        if (folder !== '' && folder !== '.' && folder !== '..' && !folder.startsWith(`..${path.sep}`) && !path.isAbsolute(folder)) {
            folders.add(folder);
        }
    }
    return [...folders].sort();
}

/**
 * What a reported change may change: the set of package folders (a `Package.swift`, or a folder, created or deleted:
 * the form a rename or move of a package folder takes), a manifest's text (a `Package.swift` changed), or nothing. A
 * path under a dot-folder or a folder the walk skips (`skipsFolder`) changes nothing.
 */
export function packageEventOf(
    relativePath: string,
    kind: 'created' | 'changed' | 'deleted',
    isFolder: () => boolean,
    skipsFolder: (name: string) => boolean
): 'folders' | 'manifest' | undefined {
    const parts = relativePath.split(path.sep);
    if (parts[0] === '..' || path.isAbsolute(relativePath) || parts.some((part) => part.startsWith('.') || skipsFolder(part))) {
        return undefined;
    }
    const name = parts[parts.length - 1];
    if (name === MANIFEST_NAME) {
        return kind === 'changed' ? 'manifest' : 'folders';
    }
    if (kind === 'changed') {
        return undefined;
    }
    // A deleted folder can't be told from a file: one without an extension counts.
    return (kind === 'created' ? isFolder() : path.extname(name) === '') ? 'folders' : undefined;
}

export interface ToolsVersion {
    major: number;
    minor: number;
    patch: number;
}

/**
 * The tools version a manifest's first line declares, read as SwiftPM reads it (measured with `swift package
 * tools-version`): `//`, optional spaces, the label in any case and a colon, optional spaces, two or three numbers,
 * then nothing but spaces, or `;` and anything. Undefined for a line SwiftPM refuses: one number, `///`, words after
 * the version, no label.
 */
export function readToolsVersion(text: string): ToolsVersion | undefined {
    const first = text.split(/\r?\n/, 1)[0] ?? '';
    const match = /^\/\/(?!\/)[ \t]*swift-tools-version:[ \t]*(\d+)\.(\d+)(?:\.(\d+))?(?:;.*|[ \t]*)$/i.exec(first);
    return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? '0') } : undefined;
}

/** The language mode SwiftPM checks a manifest in: 4 below 4.2, 4.2 up to 5, then the major (measured to 6.3); 6 above. */
export function manifestLanguageMode(tools: ToolsVersion): string {
    if (tools.major < 4 || (tools.major === 4 && tools.minor < 2)) {
        return '4';
    }
    if (tools.major === 4) {
        return '4.2';
    }
    return String(Math.min(tools.major, 6));
}

/** The selected Xcode's folders a manifest is checked with, and PackageDescription's own minimum macOS version. */
export interface ManifestToolchain {
    developerDir: string;
    architecture: string;
    minimum: string;
}

/** The ManifestAPI folder of the selected Xcode's toolchain, which holds PackageDescription. */
export function manifestAPIFolder(developerDir: string): string {
    return path.join(developerDir, 'Toolchains', 'XcodeDefault.xctoolchain', 'usr', 'lib', 'swift', 'pm', 'ManifestAPI');
}

/**
 * PackageDescription's own minimum macOS version, the `-target` of its interface's module flags (SwiftPM checks a
 * manifest for the minimum of the library, which `vtool` gives as the same version); `FALLBACK_MINIMUM` where that
 * can't be read.
 */
export function packageDescriptionMinimum(manifestAPI: string, architecture: string): string {
    const file = path.join(manifestAPI, 'PackageDescription.swiftmodule', `${architecture}-apple-macos.swiftinterface`);
    try {
        // The flags are among the first lines; the interface itself is long.
        const descriptor = fs.openSync(file, 'r');
        let head: string;
        try {
            const buffer = Buffer.alloc(8192);
            head = buffer.toString('utf8', 0, fs.readSync(descriptor, buffer, 0, buffer.length, 0));
        } finally {
            fs.closeSync(descriptor);
        }
        const flags = /^\/\/ swift-module-flags:(.*)$/m.exec(head)?.[1] ?? '';
        return /(?:^|\s)-target\s+\S+-apple-macosx?(\d+(?:\.\d+)*)(?:\s|$)/.exec(flags)?.[1] ?? FALLBACK_MINIMUM;
    } catch {
        return FALLBACK_MINIMUM;
    }
}

export function manifestToolchain(developerDir: string, architecture: string): ManifestToolchain {
    return { developerDir, architecture, minimum: packageDescriptionMinimum(manifestAPIFolder(developerDir), architecture) };
}

/**
 * SwiftPM's arguments for a manifest, then the workspace's module cache as every target VSXcode serves has, then the
 * manifest itself. The rest of SwiftPM's frontend line is the driver's own (a VFS overlay, colour, the output).
 */
export function manifestArguments(manifest: string, tools: ToolsVersion, toolchain: ManifestToolchain, moduleCachePath: string): string[] {
    const toolchainDir = path.join(toolchain.developerDir, 'Toolchains', 'XcodeDefault.xctoolchain');
    const platform = path.join(toolchain.developerDir, 'Platforms', 'MacOSX.platform', 'Developer');
    const pluginServer = path.join(platform, 'usr', 'bin', 'swift-plugin-server');
    return [
        '-target', `${toolchain.architecture}-apple-macosx${toolchain.minimum}`,
        '-sdk', path.join(platform, 'SDKs', 'MacOSX.sdk'),
        '-I', path.join(platform, 'usr', 'lib'),
        '-I', manifestAPIFolder(toolchain.developerDir),
        '-F', path.join(platform, 'Library', 'Frameworks'),
        '-swift-version', manifestLanguageMode(tools),
        '-package-description-version', `${tools.major}.${tools.minor}.${tools.patch}`,
        '-plugin-path', path.join(toolchainDir, 'usr', 'lib', 'swift', 'host', 'plugins', 'testing'),
        '-module-name', 'main',
        '-external-plugin-path', `${path.join(platform, 'usr', 'lib', 'swift', 'host', 'plugins')}#${pluginServer}`,
        '-external-plugin-path', `${path.join(platform, 'usr', 'local', 'lib', 'swift', 'host', 'plugins')}#${pluginServer}`,
        '-plugin-path', path.join(toolchainDir, 'usr', 'lib', 'swift', 'host', 'plugins'),
        '-plugin-path', path.join(toolchainDir, 'usr', 'local', 'lib', 'swift', 'host', 'plugins'),
        '-module-cache-path', moduleCachePath,
        manifest
    ];
}

/** The name of a manifest's target: its folder's relative path and the file name, with `/` whatever the platform. */
export function manifestTargetName(folder: string): string {
    return `${folder.split(path.sep).join('/')}/${MANIFEST_NAME}`;
}

/** The first line of a manifest, or undefined where it can't be read: what the tools version is read from. */
export function manifestFirstLine(file: string): string | undefined {
    try {
        const descriptor = fs.openSync(file, 'r');
        try {
            const buffer = Buffer.alloc(512);
            return buffer.toString('utf8', 0, fs.readSync(descriptor, buffer, 0, buffer.length, 0)).split(/\r?\n/, 1)[0];
        } finally {
            fs.closeSync(descriptor);
        }
    } catch {
        return undefined;
    }
}

/** The target for a package folder's manifest, from its first line; undefined where SwiftPM would refuse that line. */
export function manifestTarget(workspaceFolder: string, folder: string, firstLine: string, toolchain: ManifestToolchain, moduleCachePath: string): BuildServerTarget | undefined {
    const tools = readToolsVersion(firstLine);
    if (!tools) {
        return undefined;
    }
    const manifest = path.join(workspaceFolder, folder, MANIFEST_NAME);
    return {
        name: manifestTargetName(folder),
        moduleName: 'main',
        productType: 'manifest',
        isTest: false,
        sources: [manifest],
        dependencies: [],
        packageProducts: [],
        compilerArguments: manifestArguments(manifest, tools, toolchain, moduleCachePath),
        dataModels: [],
        platform: 'macOS',
        deploymentTarget: toolchain.minimum,
        synchronizedFolders: [],
        notBuildable: true
    };
}
