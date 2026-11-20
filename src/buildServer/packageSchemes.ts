// No vscode import: scripts/prepare-check.js runs this in plain Node.
import * as path from 'path';
import { readPackageSchemeFiles } from '../parsers/schemes';
import { REFUSED_SCHEME } from './prepare';

/**
 * Which of a local package's own schemes the editor builds for a file of the package that nothing serves (its tests,
 * typically). Through the project, xcodebuild builds a package's tests only by a scheme file the package keeps, and
 * only where the project lists the package as a folder (measured); its listing of a package's scheme names no
 * target, so a candidate is judged by its builds: one that built or was refused and left the file unserved is not
 * taken for that file again.
 */

/** A file of a local package: the package's folder and the file's path within it, as the file spells it. */
export interface PackageFile {
    folder: string;
    relative: string;
}

/** A package's manifest, also one for a version of the tools. */
const MANIFEST = /^Package(@swift-[0-9][0-9.]*)?\.swift$/;

/** Whether a file is a manifest of a package (at the package's root), by its name. */
export function isManifestName(name: string): boolean {
    return MANIFEST.test(name);
}

/**
 * The local package a file lies in: the nearest of the given package folders that holds it. Undefined for a file that
 * is no Swift file, lies outside the workspace folder or every package, is the package's manifest, or lies under the
 * package's `.build` or `.swiftpm`. `key` is the form in which paths are compared.
 */
export function packageOfFile(file: string, packageFolders: readonly string[], workspaceFolder: string, key: (file: string) => string): PackageFile | undefined {
    const fileKey = key(file);
    if (!fileKey.endsWith('.swift')) {
        return undefined;
    }
    const holds = (folder: string): boolean => fileKey.startsWith(key(folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`));
    if (!holds(workspaceFolder)) {
        return undefined;
    }
    let found: string | undefined;
    for (const folder of packageFolders) {
        if (holds(folder) && (found === undefined || folder.length > found.length)) {
            found = folder;
        }
    }
    if (found === undefined) {
        return undefined;
    }
    // The file's own spelling below the folder: as many components as the folder has are passed by.
    const depth = found.split(path.sep).filter((part) => part !== '').length;
    const parts = file.split(path.sep).filter((part) => part !== '').slice(depth);
    if (parts.length === 0 || (parts.length === 1 && isManifestName(parts[0]))) {
        return undefined;
    }
    if (parts.slice(0, -1).some((part) => part === '.build' || part === '.swiftpm')) {
        return undefined;
    }
    return { folder: found, relative: parts.join(path.sep) };
}

/** Compared by code units, as the other orders of names here are. */
const byName = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * The schemes of a package that are candidates for a file of it, in the order they are taken: those naming a target
 * whose name is a folder on the file's path within the package first, then the others, each group by name. A scheme
 * that names no target of the package is none.
 */
export function packageSchemeCandidates(schemes: ReadonlyMap<string, ReadonlySet<string>>, relative: string): string[] {
    const folders = new Set(relative.split(path.sep).slice(0, -1));
    const named = [...schemes].filter(([, targets]) => targets.size > 0);
    const first = named.filter(([, targets]) => [...targets].some((target) => folders.has(target))).map(([name]) => name).sort(byName);
    const rest = named.map(([name]) => name).filter((name) => !first.includes(name)).sort(byName);
    return [...first, ...rest];
}

/** What a completed build of a package's scheme said: it built, xcodebuild refused the scheme, or it failed otherwise. */
export type PackageBuildVerdict = 'built' | 'refused' | 'failed';

/** xcodebuild's lines for a scheme it refuses before building: not configured for the action, no such scheme. */
const REFUSALS: readonly RegExp[] = [
    /^xcodebuild: error: Scheme .* is not currently configured for the .* action/,
    /^xcodebuild: error: The (?:project|workspace) named .* does not contain a scheme named /,
    REFUSED_SCHEME
];

/**
 * What a completed build said, from its exit code, whether a compiler ran and its output's lines. Refused only where
 * no compiler ran and xcodebuild said one of its refusals: exit 65 is also how a build with a compile error ends.
 */
export function packageBuildVerdict(outcome: { exitCode: number | null; compiled: boolean }, lines: readonly string[]): PackageBuildVerdict {
    if (outcome.exitCode === 0) {
        return 'built';
    }
    if (!outcome.compiled && outcome.exitCode !== null && lines.some((line) => REFUSALS.some((refusal) => refusal.test(line.trim())))) {
        return 'refused';
    }
    return 'failed';
}

export interface PackageSchemesOptions {
    /** The current user's name, for the package's folder of the user's own schemes. */
    user(): string;
    /** The form in which file paths are compared. */
    key(file: string): string;
    log(message: string): void;
    /** Reads a package's scheme files; `readPackageSchemeFiles` unless a check stands in. */
    read?(packageFolder: string, user: string): Map<string, Set<string>>;
}

export interface PackageSchemes {
    /**
     * The scheme to take for a file of a package: the first candidate not dropped for the file. Undefined where none is
     * left, which is logged once per file. `display` names the file in the log.
     */
    decide(file: PackageFile, filePath: string, display: string): string | undefined;
    /** A candidate whose last build left the file unserved: not taken for that file again in this window. */
    dropped(scheme: string, filePath: string, display: string): void;
    /** The file a candidate was taken for is served now: said once. */
    served(scheme: string, filePath: string, display: string): void;
    /** Drops, lines logged and the scheme files read are forgotten. */
    forget(): void;
}

export function createPackageSchemes(options: PackageSchemesOptions): PackageSchemes {
    const read = options.read ?? readPackageSchemeFiles;
    /** Each package's scheme files, read once until something that can change them changes. */
    const schemesOf = new Map<string, Map<string, Set<string>>>();
    /** Scheme and file pairs: a build of the scheme left the file unserved. */
    const drops = new Set<string>();
    /** Files no scheme of their package builds, said once. */
    const noneSaid = new Set<string>();
    const servedSaid = new Set<string>();
    const pair = (scheme: string, filePath: string): string => `${scheme}\t${options.key(filePath)}`;
    return {
        decide(file: PackageFile, filePath: string, display: string): string | undefined {
            let schemes = schemesOf.get(file.folder);
            if (!schemes) {
                schemes = read(file.folder, options.user());
                schemesOf.set(file.folder, schemes);
            }
            const candidate = packageSchemeCandidates(schemes, file.relative).find((scheme) => !drops.has(pair(scheme, filePath)));
            if (candidate === undefined && !noneSaid.has(options.key(filePath))) {
                noneSaid.add(options.key(filePath));
                options.log(`[schemes] no scheme of the package ${path.basename(file.folder)} builds ${display} for the destination: it keeps what it has`);
            }
            return candidate;
        },
        dropped(scheme: string, filePath: string, display: string): void {
            if (!drops.has(pair(scheme, filePath))) {
                drops.add(pair(scheme, filePath));
                options.log(`[schemes] ${scheme} left ${display} unserved for the destination: it is not taken for that file again in this window`);
            }
        },
        served(scheme: string, filePath: string, display: string): void {
            if (!servedSaid.has(pair(scheme, filePath))) {
                servedSaid.add(pair(scheme, filePath));
                options.log(`[schemes] ${display} is served now, by ${scheme}`);
            }
        },
        forget(): void {
            schemesOf.clear();
            drops.clear();
            noneSaid.clear();
            servedSaid.clear();
        }
    };
}
