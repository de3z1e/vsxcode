/**
 * The project's schemes as files say them: which targets a scheme file names, directly or through a test plan it
 * names, and what xcodebuild's own listing of a scheme's targets says. The files are only where to look: what a
 * scheme builds is xcodebuild's answer, which the language support asks before it uses a scheme.
 */

import * as fs from 'fs';
import * as path from 'path';

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** An XML attribute's value as written: its entities read. */
function decoded(value: string): string {
    return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, entity: string) => {
        if (entity.startsWith('#')) {
            const code = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
            // A code point no character has stays as written: a scheme file is read, never refused.
            return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
        }
        return ENTITIES[entity] ?? whole;
    });
}

/** The attributes of each element of a name in an XML text, in order. */
function elements(text: string, name: string): Array<Record<string, string>> {
    const found: Array<Record<string, string>> = [];
    const pattern = new RegExp(`<${name}\\b([^>]*)>`, 'g');
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        const attributes: Record<string, string> = {};
        const attribute = /([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/g;
        for (let pair = attribute.exec(match[1]); pair; pair = attribute.exec(match[1])) {
            attributes[pair[1]] = decoded(pair[2]);
        }
        found.push(attributes);
    }
    return found;
}

/**
 * What a scheme file names: the targets of the project's own container (`container:<bundle name>`) among its
 * buildable references, wherever in the file they stand, and the test plans it names, as paths relative to the
 * project's folder.
 */
export function schemeFileNames(text: string, bundleName: string): { targets: string[]; testPlans: string[] } {
    const container = `container:${bundleName}`;
    const targets = new Set<string>();
    for (const reference of elements(text, 'BuildableReference')) {
        if (reference.ReferencedContainer === container && reference.BlueprintName) {
            targets.add(reference.BlueprintName);
        }
    }
    const testPlans = new Set<string>();
    for (const plan of elements(text, 'TestPlanReference')) {
        if (plan.reference?.startsWith('container:')) {
            testPlans.add(plan.reference.slice('container:'.length));
        }
    }
    return { targets: [...targets], testPlans: [...testPlans] };
}

/** The targets of the project's own container that a test plan names; none for a text that is no test plan. */
export function testPlanTargets(text: string, bundleName: string): string[] {
    let plan: unknown;
    try {
        plan = JSON.parse(text);
    } catch {
        return [];
    }
    const entries = (plan as { testTargets?: unknown }).testTargets;
    if (!Array.isArray(entries)) {
        return [];
    }
    const container = `container:${bundleName}`;
    const targets = new Set<string>();
    for (const entry of entries) {
        const target = (entry as { target?: { name?: unknown; containerPath?: unknown } } | null)?.target;
        if (target && typeof target.name === 'string' && target.containerPath === container) {
            targets.add(target.name);
        }
    }
    return [...targets];
}

/**
 * The project's scheme files that xcodebuild reads, the shared ones and the given user's own, each by its scheme's
 * name with the targets it names directly or through a test plan. A file that cannot be read names nothing, nor does
 * one that is not a regular file of at most 1 MiB once opened (links followed: a device, a FIFO, a larger file); a
 * shared scheme and a user's of the same name are one, as for xcodebuild.
 */
export function readSchemeFiles(bundle: string, user: string): Map<string, Set<string>> {
    return readSchemes([path.join(bundle, 'xcshareddata', 'xcschemes'), path.join(bundle, 'xcuserdata', `${user}.xcuserdatad`, 'xcschemes')],
        path.basename(bundle), path.dirname(bundle));
}

/**
 * The scheme files a local package keeps, the shared ones and the given user's own under its `.swiftpm/xcode`, each by
 * its scheme's name with the targets of the package itself (`container:`) it names directly or through a test plan,
 * whose path is relative to the package's folder.
 */
export function readPackageSchemeFiles(packageFolder: string, user: string): Map<string, Set<string>> {
    const xcode = path.join(packageFolder, '.swiftpm', 'xcode');
    return readSchemes([path.join(xcode, 'xcshareddata', 'xcschemes'), path.join(xcode, 'xcuserdata', `${user}.xcuserdatad`, 'xcschemes')], '', packageFolder);
}

/** The most a scheme file or test plan is read to: the largest measured was 10 KB, a test plan 6.5 KB. */
const MAX_SCHEME_FILE_BYTES = 1024 * 1024;

/**
 * A file's text where, once opened (links followed), it is a regular file of at most `MAX_SCHEME_FILE_BYTES`; else
 * undefined, as where it can't be read. Opened without blocking, so a FIFO never holds the open, and judged on the file
 * actually read: what it reads, a file grown meanwhile included, never passes the limit.
 */
function readRegularFile(file: string): string | undefined {
    let fd: number;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    } catch {
        return undefined;
    }
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_SCHEME_FILE_BYTES) {
            return undefined;
        }
        const chunks: Buffer[] = [];
        const chunk = Buffer.alloc(64 * 1024);
        let total = 0;
        // A read can give fewer bytes than asked: until the end, or past the limit.
        for (;;) {
            const read = fs.readSync(fd, chunk, 0, chunk.length, null);
            if (read === 0) {
                break;
            }
            total += read;
            if (total > MAX_SCHEME_FILE_BYTES) {
                return undefined;
            }
            chunks.push(Buffer.from(chunk.subarray(0, read)));
        }
        return Buffer.concat(chunks, total).toString('utf8');
    } catch {
        return undefined;
    } finally {
        fs.closeSync(fd);
    }
}

/** The scheme files in the given folders, the targets of one container each names, and the test plans' under a folder. */
function readSchemes(folders: readonly string[], bundleName: string, planRoot: string): Map<string, Set<string>> {
    const schemes = new Map<string, Set<string>>();
    for (const folder of folders) {
        let names: string[];
        try {
            names = fs.readdirSync(folder);
        } catch {
            continue;
        }
        for (const name of names.filter((entry) => entry.endsWith('.xcscheme')).sort()) {
            const text = readRegularFile(path.join(folder, name));
            if (text === undefined) {
                continue;
            }
            const named = schemeFileNames(text, bundleName);
            const targets = schemes.get(name.slice(0, -'.xcscheme'.length)) ?? new Set<string>();
            for (const target of named.targets) {
                targets.add(target);
            }
            for (const plan of named.testPlans) {
                const planText = readRegularFile(path.join(planRoot, plan));
                if (planText === undefined) {
                    continue;
                }
                try {
                    for (const target of testPlanTargets(planText, bundleName)) {
                        targets.add(target);
                    }
                } catch {
                    // A plan that does not parse names nothing.
                }
            }
            schemes.set(name.slice(0, -'.xcscheme'.length), targets);
        }
    }
    return schemes;
}

/**
 * xcodebuild's list of a scheme's targets (`-showBuildSettings -json`) read: the targets in order, each once;
 * undefined for an output that is no such list.
 */
export function listedTargets(output: string): string[] | undefined {
    let entries: unknown;
    try {
        entries = JSON.parse(output);
    } catch {
        return undefined;
    }
    if (!Array.isArray(entries)) {
        return undefined;
    }
    const targets: string[] = [];
    for (const entry of entries) {
        const target = (entry as { target?: unknown } | null)?.target;
        if (typeof target !== 'string') {
            return undefined;
        }
        if (!targets.includes(target)) {
            targets.push(target);
        }
    }
    return targets;
}

/** Whether a path is one whose change makes what the schemes list be asked anew. */
export function changesSchemes(file: string): boolean {
    const name = path.basename(file);
    return name.endsWith('.xcscheme') || name.endsWith('.xctestplan') || name === 'WorkspaceSettings.xcsettings'
        || name === 'project.pbxproj' || name === 'project.xcproj';
}
