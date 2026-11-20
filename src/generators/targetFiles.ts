// No vscode import: scripts/swiftpm-project-check.js runs this in plain Node.
import * as fs from 'fs';
import * as path from 'path';

/** A target of the build graph, in the project's order: its name and the absolute paths of its Swift files. */
export interface TargetSources {
    name: string;
    sources: readonly string[];
}

export interface SharedSource {
    file: string;
    holders: string[];
    keeper: string;
}

/** A file several targets hold goes to the one with the most Swift files, the earlier in the project on a tie. */
export function keptSources(targets: readonly TargetSources[]): { kept: Map<string, string[]>; shared: SharedSource[] } {
    const holders = new Map<string, string[]>();
    for (const target of targets) {
        for (const source of target.sources) {
            const list = holders.get(source) ?? [];
            if (!list.includes(target.name)) {
                list.push(target.name);
            }
            holders.set(source, list);
        }
    }
    const order = targets.map((target, index) => ({ target, index }))
        .sort((left, right) => right.target.sources.length - left.target.sources.length || left.index - right.index);
    const keeper = new Map<string, string>();
    for (const { target } of order) {
        for (const source of target.sources) {
            if (!keeper.has(source)) {
                keeper.set(source, target.name);
            }
        }
    }
    const kept = new Map(targets.map((target) => [target.name, [...new Set(target.sources)].filter((source) => keeper.get(source) === target.name).sort()]));
    const shared = [...holders.entries()].filter(([, list]) => list.length > 1)
        .map(([file, list]) => ({ file, holders: list, keeper: keeper.get(file) as string }))
        .sort((left, right) => left.file.localeCompare(right.file));
    return { kept, shared };
}

/**
 * Whether SwiftPM never takes a file, even listed by name: a hidden one, or one in a hidden folder, below the package's
 * root (measured, SwiftPM 6.4.2).
 */
export function hiddenToSwiftPM(packageRoot: string, file: string): boolean {
    return path.relative(packageRoot, file).split(path.sep).some((part) => part.startsWith('.') && part !== '.' && part !== '..');
}

/** The Swift files SwiftPM takes from a target folder: none in a dot-folder, an exclusion (relative to the folder) or the manifest. */
export function swiftFilesUnder(folder: string, exclude: readonly string[], manifestPath: string): string[] {
    const excluded = exclude.map((entry) => path.join(folder, entry));
    const found: string[] = [];
    const walk = (current: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const place = path.join(current, entry.name);
            if (entry.name.startsWith('.') || excluded.some((other) => place === other || place.startsWith(other + path.sep))) {
                continue;
            }
            if (entry.isDirectory()) {
                walk(place);
            } else if (entry.name.endsWith('.swift') && place !== manifestPath) {
                found.push(place);
            }
        }
    };
    walk(folder);
    return found.sort();
}

/** Whether today's entry (its folder and exclusions) gives SwiftPM exactly the files the target keeps. */
export function followsFolderRule(folder: string, exclude: readonly string[], kept: readonly string[], manifestPath: string): boolean {
    const taken = swiftFilesUnder(folder, exclude, manifestPath);
    const wanted = [...kept].sort();
    return taken.length === wanted.length && taken.every((file, index) => file === wanted[index]);
}

/** The folder that holds every one of the files, relative to the package's root: `.` for the root itself. */
export function commonFolder(packageRoot: string, files: readonly string[]): string {
    let common: string[] | undefined;
    for (const file of files) {
        const parts = path.relative(packageRoot, path.dirname(file)).split(path.sep).filter((part) => part !== '' && part !== '.');
        if (common === undefined) {
            common = parts;
            continue;
        }
        let same = 0;
        while (same < common.length && same < parts.length && common[same] === parts[same]) {
            same += 1;
        }
        common = common.slice(0, same);
    }
    return common && common.length > 0 ? common.join('/') : '.';
}

/** The entry of a target whose files today's rule does not give SwiftPM. Paths relative to `path`, with `/`. */
export interface TargetLayout {
    /** Relative to the package's root, `.` for the root. */
    path: string;
    sources: string[];
    exclude: string[];
    /** The files left out because SwiftPM never takes a file in a hidden folder. */
    hidden: string[];
}

const slashed = (relative: string): string => relative.split(path.sep).join('/');

/**
 * A target's files split by what SwiftPM can take: those in a hidden folder (never taken, even listed by name) and those
 * outside the package's root (SwiftPM refuses a target whose folder lies outside it) set apart from the rest.
 */
export function usableFiles(packageRoot: string, kept: readonly string[]): { files: string[]; hidden: string[]; outside: string[] } {
    const outside = kept.filter((file) => {
        const relative = path.relative(packageRoot, file);
        return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
    });
    const away = new Set(outside);
    const hidden = kept.filter((file) => !away.has(file) && hiddenToSwiftPM(packageRoot, file));
    for (const file of hidden) {
        away.add(file);
    }
    return { files: kept.filter((file) => !away.has(file)), hidden, outside };
}

/**
 * Owned synchronized folders are listed whole so a Swift file created there later joins the target with no new manifest
 * (measured); everything else under the path is excluded, also inside listed folders, since SwiftPM takes resources and
 * a bundle's Swift files by itself. An owned folder holding none of the files, or inside another, gives no entry.
 */
export function targetLayout(packageRoot: string, kept: readonly string[], ownedFolders: readonly string[], manifestPath: string): TargetLayout {
    const { files, hidden } = usableFiles(packageRoot, kept);
    const relativePath = commonFolder(packageRoot, files);
    const base = relativePath === '.' ? packageRoot : path.join(packageRoot, relativePath);
    const under = (folder: string, place: string): boolean => place === folder || place.startsWith(folder + path.sep);
    const holding = new Set<string>();
    for (const file of files) {
        for (let folder = path.dirname(file); under(base, folder); folder = path.dirname(folder)) {
            holding.add(folder);
            if (folder === base) {
                break;
            }
        }
    }
    const folders = [...new Set(ownedFolders)]
        .filter((folder) => under(base, folder) && holding.has(folder))
        .sort();
    const listed = folders.filter((folder) => !folders.some((other) => other !== folder && under(other, folder)));
    const byFile = files.filter((file) => !listed.some((folder) => under(folder, file)));
    const sources = [
        ...listed.map((folder) => slashed(path.relative(base, folder)) || '.'),
        ...byFile.map((file) => slashed(path.relative(base, file)))
    ];
    const keep = new Set(files);
    const exclude: string[] = [];
    const cover = (folder: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(folder, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
            const place = path.join(folder, entry.name);
            if (entry.name.startsWith('.') || place === manifestPath) {
                continue;
            }
            // A folder that holds the target's files is never excluded, a link to a folder included: the graph names files through it.
            if (holding.has(place)) {
                cover(place);
            } else if (!keep.has(place)) {
                exclude.push(slashed(path.relative(base, place)));
            }
        }
    };
    cover(base);
    return { path: relativePath, sources, exclude: exclude.sort(), hidden };
}

/** A path or a file name as a Swift string literal's contents: a backslash and a double quote escaped. */
export function swiftStringContents(text: string): string {
    return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
