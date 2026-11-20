// Free of vscode and outside buildServer/: package mode uses it and must load none of the in-memory mode's modules.
import * as path from 'path';

/** The manifest a package folder holds; a manifest for a version of the tools (`Package@swift-6.0.swift`) is not served. */
export const MANIFEST_NAME = 'Package.swift';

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
