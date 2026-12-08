import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

/**
 * The Testing view's tree as plain data: target → class or suite → test, from SourceKit-LSP's `workspace/tests` answer (the
 * in-memory mode) or from a scan of each test target's folder (package mode, and where the server answers nothing).
 * Also the id an XCTest console line names, and when a discovery may run. No `vscode` here: the controller turns the
 * nodes into test items.
 */

/** Zero-based, as SourceKit-LSP and VS Code count. */
export interface TestRange {
    startLine: number;
    startCharacter: number;
    endLine: number;
    endCharacter: number;
}

/** What a node is: a test target, an XCTest class, a Swift Testing suite, or a test (a method or a test function). */
export type TestNodeKind = 'target' | 'class' | 'suite' | 'test';

export interface TestNode {
    /**
     * xcodebuild's identifier, which `-only-testing:` takes as it is: `Target`, `Target/Class`, `Target/Class/method`;
     * a Swift Testing test keeps its parentheses and argument labels (`Target/Suite/Nested/test()`, `Target/free()`).
     */
    id: string;
    label: string;
    kind: TestNodeKind;
    file?: string;
    range?: TestRange;
    children: TestNode[];
}

/** The tests, the classes and suites, and the targets of a tree, counted by kind at any depth. */
export function countTree(nodes: readonly TestNode[]): { tests: number; classes: number; targets: number } {
    const counts = { tests: 0, classes: 0, targets: 0 };
    const walk = (node: TestNode): void => {
        if (node.kind === 'test') {
            counts.tests += 1;
        } else if (node.kind === 'target') {
            counts.targets += 1;
        } else {
            counts.classes += 1;
        }
        node.children.forEach(walk);
    };
    nodes.forEach(walk);
    return counts;
}

/** One item of SourceKit-LSP's `workspace/tests` answer (its experimental request, version 2). */
export interface SourceKitTestItem {
    /** `<module>.<Class>` for a class, `<module>.<Class>/<method>()` for a method; Swift Testing names its own way. */
    id: string;
    label: string;
    /** `XCTest` or `swift-testing`. */
    style: string;
    location?: { uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } };
    children?: SourceKitTestItem[];
}

/**
 * A test target as the build graph gives it, with every file it holds: SourceKit-LSP lists a file that two targets hold
 * once, under the module of the one that keeps it, while each of them runs its tests.
 */
export interface TestTargetSources {
    name: string;
    moduleName: string;
    sources: readonly string[];
}

/** What the in-memory language support hands the Testing view. */
export interface LanguageTests {
    items: readonly SourceKitTestItem[];
    targets: readonly TestTargetSources[];
}

/** XCTest's method ids in SourceKit-LSP's answer end in `()`, which xcodebuild's identifier and console lines don't. */
const CALL_SUFFIX = /\(\)$/;

function fileOf(location: SourceKitTestItem['location']): string | undefined {
    if (!location || !location.uri.startsWith('file:')) {
        return undefined;
    }
    try {
        return path.normalize(fileURLToPath(location.uri));
    } catch {
        return undefined;
    }
}

function rangeOf(location: SourceKitTestItem['location']): TestRange | undefined {
    return location && {
        startLine: location.range.start.line,
        startCharacter: location.range.start.character,
        endLine: location.range.end.line,
        endCharacter: location.range.end.character
    };
}

/**
 * The tree SourceKit-LSP's answer gives: under every test target whose sources hold an item's file (else under every
 * test target of the module its id names), its XCTest classes and their methods, and with `swiftTesting` its Swift
 * Testing suites (nested ones as the child items SourceKit-LSP gives them), tests and free test functions. An item whose
 * id names no test target's module is left out and counted.
 */
export function testTreeFromSourceKit(
    items: readonly SourceKitTestItem[],
    targets: readonly TestTargetSources[],
    options: { swiftTesting?: boolean } = {}
): { nodes: TestNode[]; leftOut: number } {
    // Longest first: a module whose name begins with another's (`AppTests`, `AppTestsUI`) is matched by its own.
    const modules = [...new Set(targets.map((target) => target.moduleName))].sort((a, b) => b.length - a.length);
    const holders = new Map<string, string[]>();
    for (const target of targets) {
        for (const source of target.sources) {
            const key = path.normalize(source);
            const names = holders.get(key);
            if (names === undefined) {
                holders.set(key, [target.name]);
            } else if (!names.includes(target.name)) {
                names.push(target.name);
            }
        }
    }
    const classesOf = new Map<string, Map<string, TestNode>>();
    let leftOut = 0;
    /** A Swift Testing item and the items under it, ids from the module's prefix on: a test's ends with its parentheses. */
    const swiftTestingNode = (item: SourceKitTestItem, targetName: string, module: string): TestNode => {
        const own = item.id.startsWith(`${module}.`) ? item.id.slice(module.length + 1) : item.id;
        return {
            id: `${targetName}/${own}`,
            label: item.label,
            kind: own.endsWith(')') ? 'test' : 'suite',
            file: fileOf(item.location),
            range: rangeOf(item.location),
            children: (item.children ?? []).filter((child) => child.style !== 'XCTest').map((child) => swiftTestingNode(child, targetName, module))
        };
    };
    for (const item of items) {
        if (item.style !== 'XCTest' && !options.swiftTesting) {
            continue;
        }
        const module = modules.find((name) => item.id.startsWith(`${name}.`));
        if (module === undefined) {
            leftOut += 1;
            continue;
        }
        const className = item.id.slice(module.length + 1);
        const file = fileOf(item.location);
        const holding = file === undefined ? undefined : holders.get(file);
        const places = holding && holding.length > 0
            ? holding
            : targets.filter((target) => target.moduleName === module).map((target) => target.name);
        for (const targetName of places) {
            let classes = classesOf.get(targetName);
            if (classes === undefined) {
                classes = new Map();
                classesOf.set(targetName, classes);
            }
            if (item.style !== 'XCTest') {
                const suite = swiftTestingNode(item, targetName, module);
                if (!classes.has(suite.id)) {
                    classes.set(suite.id, suite);
                }
                continue;
            }
            const classId = `${targetName}/${className}`;
            let node = classes.get(classId);
            if (node === undefined) {
                node = { id: classId, label: item.label, kind: 'class', file, range: rangeOf(item.location), children: [] };
                classes.set(classId, node);
            }
            for (const child of item.children ?? []) {
                if (child.style !== 'XCTest') {
                    continue;
                }
                const own = child.id.startsWith(`${item.id}/`) ? child.id.slice(item.id.length + 1) : child.id.slice(child.id.lastIndexOf('/') + 1);
                const methodId = `${classId}/${own.replace(CALL_SUFFIX, '')}`;
                if (!node.children.some((method) => method.id === methodId)) {
                    node.children.push({ id: methodId, label: child.label, kind: 'test', file: fileOf(child.location), range: rangeOf(child.location), children: [] });
                }
            }
        }
    }
    const nodes = [...classesOf.keys()].sort().map((name): TestNode => ({ id: name, label: name, kind: 'target', children: [...(classesOf.get(name)?.values() ?? [])] }));
    return { nodes, leftOut };
}

/**
 * A test target's tests as the scan finds them: classes declared directly on `XCTestCase` and the `func test…()` their
 * bodies hold, in the target's folder and every folder under it.
 */
export function scanTestFiles(targetName: string, folder: string): TestNode {
    const classes = new Map<string, TestNode>();
    const walk = (directory: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(directory, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const fullPath = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                walk(fullPath);
            } else if (entry.name.endsWith('.swift')) {
                for (const node of scanTestFile(targetName, fullPath)) {
                    // A later file declaring the same class takes its place, as the view's collection does.
                    classes.delete(node.id);
                    classes.set(node.id, node);
                }
            }
        }
    };
    walk(folder);
    return { id: targetName, label: targetName, kind: 'target', children: [...classes.values()] };
}

/** Scans a test target's explicit `.swift` files directly to avoid walking unrelated or shared directories. */
export function scanTestSources(targetName: string, files: readonly string[]): TestNode {
    const classes = new Map<string, TestNode>();
    for (const filePath of files) {
        if (!filePath.endsWith('.swift')) { continue; }
        for (const node of scanTestFile(targetName, filePath)) {
            classes.delete(node.id);
            classes.set(node.id, node);
        }
    }
    return { id: targetName, label: targetName, kind: 'target', children: [...classes.values()] };
}

function scanTestFile(targetName: string, filePath: string): TestNode[] {
    let content: string;
    try {
        content = fs.readFileSync(filePath, 'utf8');
    } catch {
        return [];
    }
    const classRegex = /(?:(?:public|internal|open)\s+)?(?:final\s+)?class\s+(\w+)\s*:\s*XCTestCase/g;
    const classPositions: { className: string; startIndex: number }[] = [];
    let classMatch: RegExpExecArray | null;
    while ((classMatch = classRegex.exec(content)) !== null) {
        classPositions.push({ className: classMatch[1], startIndex: classMatch.index });
    }
    const lineAt = (offset: number): number => content.substring(0, offset).split('\n').length - 1;
    const nodes: TestNode[] = [];
    for (let i = 0; i < classPositions.length; i++) {
        const { className, startIndex } = classPositions[i];
        const classLine = lineAt(startIndex);
        const classId = `${targetName}/${className}`;
        const node: TestNode = {
            id: classId, label: className, kind: 'class', file: filePath,
            range: { startLine: classLine, startCharacter: 0, endLine: classLine, endCharacter: 0 }, children: []
        };
        const endIndex = i + 1 < classPositions.length ? classPositions[i + 1].startIndex : content.length;
        const classBody = content.slice(startIndex, endIndex);
        const methodRegex = /func\s+(test\w+)\s*\(\s*\)/g;
        let methodMatch: RegExpExecArray | null;
        while ((methodMatch = methodRegex.exec(classBody)) !== null) {
            const methodLine = lineAt(startIndex + methodMatch.index);
            const methodId = `${classId}/${methodMatch[1]}`;
            // A method declared twice is one item, the later one, as the view's collection keeps it.
            node.children = node.children.filter((method) => method.id !== methodId);
            node.children.push({
                id: methodId, label: `${methodMatch[1]}()`, kind: 'test', file: filePath,
                range: { startLine: methodLine, startCharacter: 0, endLine: methodLine, endCharacter: 0 }, children: []
            });
        }
        nodes.push(node);
    }
    return nodes;
}

/**
 * The item an XCTest console line names, `-[Module.Class method]`, given the test targets of each module: of those, the
 * first by name whose tree holds `Target/Class/method`. A name without a module is looked for in every target given.
 */
export function consoleTestId(
    qualifiedClass: string,
    method: string,
    targetsOfModule: (module: string) => readonly string[],
    allTargets: readonly string[],
    has: (id: string) => boolean
): string | undefined {
    const parts = qualifiedClass.split('.');
    const className = parts[parts.length - 1];
    const candidates = parts.length > 1 ? targetsOfModule(parts[0]) : allTargets;
    for (const target of [...candidates].sort()) {
        const id = `${target}/${className}/${method}`;
        if (has(id)) {
            return id;
        }
    }
    return undefined;
}

/**
 * When the Testing view's tree is discovered. An ask is explicit (VS Code resolving the view, its refresh button) or
 * automatic (a project-file change, SourceKit-LSP's refresh request). While `lazy` (SourceKit-LSP answers, which costs
 * the first diagnostics of a window 0.4 to 0.6 s on a large project when they meet), automatic asks do nothing until an
 * explicit one came. One discovery runs at a time and asks meanwhile bring one more; none starts while a test run is under
 * way, and one whose answer lands after a run started is refused (`mayApply`), with one more after the last run.
 */
export class DiscoveryQueue {
    private asked = false;
    private running = false;
    private again = false;
    private runs = 0;
    private runsBegun = 0;
    private begunAt = 0;
    /** Settles the asks that wait for the discovery after the current one. */
    private waiting: Array<() => void> = [];

    constructor(private readonly discover: () => Promise<void>, private readonly lazy: () => boolean) {}

    /** Asks for a discovery; resolves once the one that answers this ask has ended, at once for an ask that does nothing. */
    ask(explicit: boolean): Promise<void> {
        if (explicit) {
            this.asked = true;
        } else if (!this.asked && this.lazy()) {
            return Promise.resolve();
        }
        if (this.running || this.runs > 0) {
            this.again = true;
            return new Promise((resolve) => this.waiting.push(resolve));
        }
        return this.start();
    }

    runStarted(): void {
        this.runs += 1;
        this.runsBegun += 1;
        if (this.running) {
            // Its answer will be refused: the tree is discovered again once the runs are over.
            this.again = true;
        }
    }

    runEnded(): void {
        this.runs = Math.max(0, this.runs - 1);
        if (this.runs === 0 && this.again && !this.running) {
            void this.next();
        }
    }

    /** Whether the discovery under way may replace the tree: no run has started since it began, and none is under way. */
    mayApply(): boolean {
        return this.runs === 0 && this.runsBegun === this.begunAt;
    }

    private next(): Promise<void> {
        this.again = false;
        const settled = this.waiting;
        this.waiting = [];
        const started = this.start();
        void started.then(() => settled.forEach((resolve) => resolve()));
        return started;
    }

    private start(): Promise<void> {
        this.running = true;
        this.begunAt = this.runsBegun;
        return (async () => {
            try {
                await this.discover();
            } catch {
                // The discoverer says what failed; the next ask tries again.
            } finally {
                this.running = false;
                if (this.again && this.runs === 0) {
                    void this.next();
                }
            }
        })();
    }
}
